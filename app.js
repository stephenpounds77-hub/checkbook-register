/* Checkbook Register — vanilla JS + Supabase.
   Register is oldest first with a running balance, and opens landed on the
   most recent entries (scrolled to the bottom), matching the old Space. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const views = { signin: $("signin-view"), setup: $("setup-view"), app: $("app-view") };

  function show(name) {
    for (const k of Object.keys(views)) views[k].hidden = k !== name;
  }

  const cfg = window.CHECKBOOK_CONFIG || {};
  if (
    !cfg.SUPABASE_URL ||
    cfg.SUPABASE_URL.includes("PASTE-") ||
    !cfg.SUPABASE_ANON_KEY ||
    cfg.SUPABASE_ANON_KEY.includes("PASTE-") ||
    !window.supabase
  ) {
    show("setup");
    return;
  }

  // Session storage: IndexedDB first. iOS clears localStorage for
  // home-screen web apps when they close (found live Dec 29, 2026: Stephen
  // signed in with a code, closed, reopened, and was asked again), while
  // IndexedDB is kept as real app data. Falls back to localStorage.
  const idbStorage = {
    _db: null,
    _open() {
      if (this._db) return Promise.resolve(this._db);
      return new Promise((resolve, reject) => {
        const req = window.indexedDB.open("checkbook-auth", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("kv");
        req.onsuccess = () => { this._db = req.result; resolve(this._db); };
        req.onerror = () => reject(req.error);
      });
    },
    async _req(mode, make) {
      const db = await this._open();
      return new Promise((resolve, reject) => {
        const store = db.transaction("kv", mode).objectStore("kv");
        const req = make(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },
    async getItem(key) {
      try {
        const v = await this._req("readonly", (s) => s.get(key));
        return v === undefined ? null : v;
      } catch { return window.localStorage.getItem(key); }
    },
    async setItem(key, value) {
      try { await this._req("readwrite", (s) => s.put(value, key)); }
      catch { window.localStorage.setItem(key, value); }
    },
    async removeItem(key) {
      try { await this._req("readwrite", (s) => s.delete(key)); }
      catch { window.localStorage.removeItem(key); }
    },
  };

  // Device key: the home-screen icon's URL ends with #k=<key>. iOS wipes
  // every kind of storage for home-screen apps, but the icon's own address
  // cannot be wiped — so the key rides in the address and is sent as a
  // header the database checks (device_key_ok in the SQL schema). With a
  // key, no sign-in at all; without one, the email flow applies.
  const deviceKey =
    (window.location.search.match(/k=([A-Za-z0-9]+)/) ||
      window.location.hash.match(/k=([A-Za-z0-9]+)/) ||
      [])[1] || "";
  const deviceMode = deviceKey.length >= 16;

  const db = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { storage: idbStorage, persistSession: true, autoRefreshToken: true },
    global: deviceMode ? { headers: { "x-device-key": deviceKey } } : {},
  });

  // ---- money helpers (all math in integer cents) ----
  const toCents = (dollars) => Math.round(Number(dollars) * 100);
  const fmt = (cents) => {
    const sign = cents < 0 ? "-" : "";
    const abs = Math.abs(cents);
    return (
      sign +
      "$" +
      Math.floor(abs / 100).toLocaleString("en-US") +
      "." +
      String(abs % 100).padStart(2, "0")
    );
  };
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));

  // ---- state ----
  let accounts = [];
  let accountId = null;
  let entries = []; // oldest first, each with _balanceCents computed
  let editingId = null;
  let moneyIn = false;

  // ---- auth: email sign-in link + code, no password (Dec 29, 2026) ----
  // The link signs in a regular browser. The home-screen app is its own
  // storage container on iOS and a link can never open inside it, so the
  // email also carries a 6-digit code to type into the app itself; that
  // session persists in the app's own storage.
  let otpEmail = "";

  $("signin-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("signin-error").textContent = "";
    $("signin-note").textContent = "";
    otpEmail = $("signin-email").value.trim();
    const { error } = await db.auth.signInWithOtp({
      email: otpEmail,
      options: {
        emailRedirectTo: window.location.origin + window.location.pathname,
        shouldCreateUser: false,
      },
    });
    if (error) {
      $("signin-error").textContent = error.message;
      return;
    }
    $("signin-note").textContent =
      "Email sent. On a computer or in this browser you can tap the link in it. In this home-screen app, type the 6-digit code from the email below.";
    $("signin-form").hidden = true;
    $("code-form").hidden = false;
    $("code-input").focus();
  });

  $("code-back").addEventListener("click", () => {
    $("code-form").hidden = true;
    $("signin-form").hidden = false;
    $("code-error").textContent = "";
  });

  $("code-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("code-error").textContent = "";
    const { error } = await db.auth.verifyOtp({
      email: otpEmail,
      token: $("code-input").value.trim(),
      type: "email",
    });
    if (error) {
      $("code-error").textContent = error.message;
      return;
    }
    // Session is set; onAuthStateChange swaps to the register.
  });

  $("signout-btn").addEventListener("click", () => db.auth.signOut());

  db.auth.onAuthStateChange((_event, session) => {
    if (deviceMode) return; // the key, not a session, opens the register
    if (session) {
      show("app");
      loadAccounts();
    } else {
      show("signin");
    }
  });

  if (deviceMode) {
    $("signout-btn").hidden = true;
    show("app");
    loadAccounts().then((ok) => {
      if (ok === false) show("signin"); // key rejected: fall back to email
    });
  }

  // ---- data ----
  async function loadAccounts() {
    const { data, error } = await db.from("accounts").select("id, name").order("id");
    if (error) {
      alert("Could not load accounts: " + error.message);
      return false;
    }
    accounts = data || [];
    const picker = $("account-picker");
    picker.innerHTML = accounts
      .map((a) => `<option value="${a.id}">${esc(a.name)}</option>`)
      .join("");
    if (!accounts.length) {
      $("register").innerHTML = '<p class="empty-note">No accounts yet.</p>';
      return;
    }
    if (!accountId || !accounts.some((a) => a.id === accountId)) {
      accountId = accounts[0].id;
    }
    picker.value = String(accountId);
    loadEntries();
  }

  $("account-picker").addEventListener("change", (ev) => {
    accountId = Number(ev.target.value);
    loadEntries();
  });

  async function loadEntries() {
    // PostgREST returns at most 1000 rows per request — page through.
    const rows = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await db
        .from("entries")
        .select("id, account_id, entry_date, payee, memo, amount, cleared")
        .eq("account_id", accountId)
        .order("entry_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) {
        alert("Could not load the register: " + error.message);
        return;
      }
      rows.push(...data);
      if (data.length < pageSize) break;
    }
    let run = 0;
    entries = rows.map((r) => {
      const cents = toCents(r.amount);
      run += cents;
      return { ...r, _cents: cents, _balanceCents: run };
    });
    renderTotals();
    renderRegister();
    renderPayeeList();
  }

  function renderTotals() {
    let balance = 0, cleared = 0;
    for (const e of entries) {
      balance += e._cents;
      if (e.cleared) cleared += e._cents;
    }
    $("total-balance").textContent = fmt(balance);
    $("total-cleared").textContent = fmt(cleared);
    $("total-outstanding").textContent = fmt(balance - cleared);
  }

  function renderRegister() {
    const reg = $("register");
    if (!entries.length) {
      reg.innerHTML = '<p class="empty-note">No entries yet.</p>';
      return;
    }
    const parts = [];
    for (const e of entries) {
      const d = e.entry_date; // yyyy-mm-dd
      const short = d.slice(5, 7) + "/" + d.slice(8, 10) + "/" + d.slice(2, 4);
      parts.push(
        `<button type="button" class="entry-row" data-id="${e.id}">` +
          `<span class="clr"><input type="checkbox" data-clr="${e.id}" ${e.cleared ? "checked" : ""} aria-label="Cleared"></span>` +
          `<span class="date">${short}</span>` +
          `<span class="payee">${esc(e.payee)}</span>` +
          `<span class="amount ${e._cents < 0 ? "out" : "in"}">${fmt(e._cents)}</span>` +
          `<span class="memo">${esc(e.memo || "")}</span>` +
          `<span class="balance">${fmt(e._balanceCents)}</span>` +
          `</button>`
      );
    }
    reg.innerHTML = parts.join("");
    // Land on the most recent entries.
    reg.scrollTop = reg.scrollHeight;
  }

  function renderPayeeList() {
    const counts = new Map();
    for (const e of entries) {
      if (e.payee) counts.set(e.payee, (counts.get(e.payee) || 0) + 1);
    }
    const payees = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
    $("payee-list").innerHTML = payees.map((p) => `<option value="${esc(p)}">`).join("");
  }

  // ---- register interactions ----
  $("register").addEventListener("click", (ev) => {
    const row = ev.target.closest(".entry-row");
    if (!row) return;
    if (ev.target.matches("input[data-clr]")) return; // handled by change
    openForm(Number(row.dataset.id));
  });

  $("register").addEventListener("change", async (ev) => {
    const box = ev.target.closest("input[data-clr]");
    if (!box) return;
    const id = Number(box.dataset.clr);
    const { error } = await db
      .from("entries")
      .update({ cleared: box.checked })
      .eq("id", id);
    if (error) {
      alert("Could not save: " + error.message);
      box.checked = !box.checked;
      return;
    }
    const entry = entries.find((e) => e.id === id);
    if (entry) entry.cleared = box.checked;
    renderTotals();
  });

  // ---- entry form ----
  const modal = $("entry-modal");

  function setInOut(isIn) {
    moneyIn = isIn;
    $("f-in").classList.toggle("selected", isIn);
    $("f-out").classList.toggle("selected", !isIn);
  }
  $("f-in").addEventListener("click", () => setInOut(true));
  $("f-out").addEventListener("click", () => setInOut(false));

  function todayLocal() {
    const t = new Date();
    const m = String(t.getMonth() + 1).padStart(2, "0");
    const d = String(t.getDate()).padStart(2, "0");
    return `${t.getFullYear()}-${m}-${d}`;
  }

  function openForm(id) {
    editingId = id || null;
    $("entry-error").textContent = "";
    $("entry-delete").hidden = !editingId;
    $("entry-form-title").textContent = editingId ? "Edit entry" : "Add entry";
    if (editingId) {
      const e = entries.find((x) => x.id === editingId);
      if (!e) return;
      $("f-date").value = e.entry_date;
      $("f-payee").value = e.payee || "";
      $("f-memo").value = e.memo || "";
      $("f-amount").value = (Math.abs(e._cents) / 100).toFixed(2);
      $("f-cleared").checked = !!e.cleared;
      setInOut(e._cents > 0);
    } else {
      $("f-date").value = todayLocal();
      $("f-payee").value = "";
      $("f-memo").value = "";
      $("f-amount").value = "";
      $("f-cleared").checked = false;
      setInOut(false);
    }
    modal.hidden = false;
  }

  function closeForm() {
    modal.hidden = true;
    editingId = null;
  }

  $("add-btn").addEventListener("click", () => openForm(null));
  $("entry-cancel").addEventListener("click", closeForm);
  modal.addEventListener("click", (ev) => {
    if (ev.target === modal) closeForm();
  });

  $("entry-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("entry-error").textContent = "";
    const amountAbs = Math.abs(Number($("f-amount").value));
    if (!Number.isFinite(amountAbs)) {
      $("entry-error").textContent = "Enter an amount.";
      return;
    }
    const signed = (moneyIn ? amountAbs : -amountAbs).toFixed(2);
    const row = {
      account_id: accountId,
      entry_date: $("f-date").value,
      payee: $("f-payee").value.trim(),
      memo: $("f-memo").value.trim() || null,
      amount: Number(signed),
      cleared: $("f-cleared").checked,
    };
    if (!row.entry_date) {
      $("entry-error").textContent = "Pick a date.";
      return;
    }
    const { error } = editingId
      ? await db.from("entries").update(row).eq("id", editingId)
      : await db.from("entries").insert(row);
    if (error) {
      $("entry-error").textContent = error.message;
      return;
    }
    closeForm();
    loadEntries();
  });

  $("entry-delete").addEventListener("click", async () => {
    if (!editingId) return;
    if (!confirm("Delete this entry?")) return;
    const { error } = await db.from("entries").delete().eq("id", editingId);
    if (error) {
      $("entry-error").textContent = error.message;
      return;
    }
    closeForm();
    loadEntries();
  });

  // ---- service worker (app shell only; data is always live) ----
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .register("sw.js")
      .then((reg) => reg.update())
      .catch(() => {});
  }
})();
