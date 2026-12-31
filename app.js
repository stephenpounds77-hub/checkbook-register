/* Checkbook Register — vanilla JS + Supabase.
   Register is oldest first with a running balance, and opens landed on the
   most recent entries (scrolled to the bottom), matching the old Space. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const views = { signin: $("signin-view"), setup: $("setup-view"), app: $("app-view") };

  function show(name) {
    for (const k of Object.keys(views)) views[k].hidden = k !== name;
    // Re-place the rail once the app view is actually visible: the CSS
    // segment probe reads zeroes while the view is hidden.
    if (name === "app") placeRail();
  }

  // Root-scroll guard (Dec 31, 2026): the stylesheet fixes html/body
  // so the document cannot scroll or rubber-band at all — Stephen's
  // screen recording showed the whole form panel, pinned bars and
  // all, wobbling on drag because the drag was moving the root, not
  // the panel. This listener is the second line of defence: a drag
  // that starts on chrome — a panel's title or buttons, the topbar,
  // the gaps, the strip — is cancelled outright, so the gesture has
  // nowhere to go. Only the two designated scrollers may move: the
  // register list and a form's fields band, and everything
  // interactive lives inside one of them (rows and cleared toggles in
  // .register; every input, select and the date field in .panel-body).
  // Taps and clicks are untouched — this listens to touchmove only.
  document.addEventListener(
    "touchmove",
    (ev) => {
      const t = ev.target;
      if (t && t.closest && t.closest(".register, .panel-body")) return;
      ev.preventDefault();
    },
    { passive: false }
  );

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
  let searchQuery = "";
  let rules = []; // recurring rules for the current account
  let recurringAvailable = null; // null = not probed yet, false = table missing
  let recMoneyIn = false;
  let pendingRepeatRuleId = null; // rule made by a Repeat-this-entry save whose entry stamp has not landed yet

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
    // Recurring generation first, so freshly generated entries are in the
    // list this load renders. A no-op until the recurring table exists.
    generateRecurring().finally(() => loadEntries());
  }

  $("account-picker").addEventListener("change", (ev) => {
    accountId = Number(ev.target.value);
    generateRecurring().finally(() => loadEntries());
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

  function matchesSearch(e) {
    const q = searchQuery;
    if (!q) return true;
    if ((e.payee || "").toLowerCase().includes(q)) return true;
    if ((e.memo || "").toLowerCase().includes(q)) return true;
    const amt = Math.abs(e._cents) / 100;
    return amt.toFixed(2).includes(q) || String(amt).includes(q);
  }

  function renderRegister() {
    const reg = $("register");
    if (!entries.length) {
      reg.innerHTML = '<p class="empty-note">No entries yet.</p>';
      return;
    }
    // Search filters the display only: every row keeps the running balance
    // computed over the full register.
    const visible = entries.filter(matchesSearch);
    if (!visible.length) {
      reg.innerHTML = '<p class="empty-note">No matching entries.</p>';
      return;
    }
    const parts = [];
    for (const e of visible) {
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
    // Land on the most recent entries; a search reads from the top.
    reg.scrollTop = searchQuery ? 0 : reg.scrollHeight;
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

  // While either form sheet is open, the register behind it is locked
  // (style.css: #app-view.form-open .register) so a drag lands on the
  // sheet or on nothing, never on the list behind. Called at every
  // point where a sheet opens or closes.
  function syncFormLock() {
    const open = !$("entry-modal").hidden || !$("recurring-modal").hidden;
    $("app-view").classList.toggle("form-open", open);
  }

  function setInOut(isIn) {
    moneyIn = isIn;
    $("f-in").classList.toggle("selected", isIn);
    $("f-out").classList.toggle("selected", !isIn);
  }
  $("f-in").addEventListener("click", () => setInOut(true));
  $("f-out").addEventListener("click", () => setInOut(false));

  $("f-repeat").addEventListener("change", () => {
    $("f-frequency-row").hidden = !$("f-repeat").checked;
  });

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
    // "Repeat this entry" rides on the recurring table: where that table
    // does not exist the row does not appear at all and the form behaves
    // exactly as before. Every open starts it fresh — unchecked, the
    // "How often" select hidden and back to Monthly, no pending rule —
    // including when editing an entry that already repeats: checking it
    // there makes a NEW rule from the entry as it stands (rules are
    // still managed in the Recurring view).
    pendingRepeatRuleId = null;
    $("f-repeat-wrap").hidden = recurringAvailable !== true;
    $("f-repeat").checked = false;
    $("f-frequency-row").hidden = true;
    $("f-frequency").value = "monthly";
    modal.hidden = false;
    syncFormLock();
  }

  function closeForm() {
    modal.hidden = true;
    editingId = null;
    syncFormLock();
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
    const repeat = $("f-repeat").checked && recurringAvailable === true;
    if (repeat && !row.payee) {
      // A rule needs a name; the recurring form asks for one too.
      $("entry-error").textContent = "Enter a payee — a repeating entry needs a name.";
      return;
    }
    const { data: savedRows, error } = editingId
      ? await db.from("entries").update(row).eq("id", editingId).select("id")
      : await db.from("entries").insert(row).select("id");
    if (error) {
      $("entry-error").textContent = error.message;
      return;
    }
    if (!repeat) {
      closeForm();
      loadEntries();
      return;
    }
    // The entry is saved from here on, whatever happens to the repeat.
    // A brand-new entry becomes the one being edited, so if the repeat
    // setup fails and Save is tapped again it updates this entry
    // instead of adding a second copy.
    const savedId = editingId || (savedRows && savedRows[0] && savedRows[0].id);
    if (!editingId && savedId) {
      editingId = savedId;
      $("entry-form-title").textContent = "Edit entry";
      $("entry-delete").hidden = false;
    }
    const ruleErr = await setupRepeat(row, savedId);
    if (ruleErr) {
      $("entry-error").textContent =
        "Your entry was saved, but the repeat could not be set up: " +
        (ruleErr.message || ruleErr);
      loadEntries();
      return;
    }
    closeForm();
    // The new rule generates its later occurrences right away.
    await generateRecurring();
    loadEntries();
  });

  // "Repeat this entry": build a recurring rule out of the entry just
  // saved, then stamp that entry as the rule's first occurrence. Rules
  // store the amount exactly as entries do — signed, negative for money
  // out (both forms compute it the same way, and generation copies the
  // rule's amount into new entries verbatim) — so the entry's own signed
  // amount goes in unchanged. last_generated starts at the entry's date,
  // so generation produces the NEXT occurrence onward and can never
  // duplicate the entry just made (the generation upsert on
  // recurring_id + recurring_date is the backstop). Returns null on
  // success, the error otherwise; the caller keeps the saved entry
  // either way.
  async function setupRepeat(row, savedId) {
    if (!savedId) return new Error("the saved entry was not found");
    try {
      let ruleId = pendingRepeatRuleId;
      if (!ruleId) {
        const { data, error } = await db
          .from("recurring_rules")
          .insert({
            account_id: accountId,
            name: row.payee,
            note: row.memo,
            amount: row.amount,
            frequency: $("f-frequency").value,
            start_date: row.entry_date,
            last_generated: row.entry_date,
            active: true,
          })
          .select("id");
        if (error) return error;
        ruleId = data && data[0] && data[0].id;
        if (!ruleId) return new Error("the repeat was not created");
        // Remembered so a retry after a failed stamp reuses this rule
        // instead of creating a second one.
        pendingRepeatRuleId = ruleId;
      }
      const { error: stampErr } = await db
        .from("entries")
        .update({ recurring_id: ruleId, recurring_date: row.entry_date })
        .eq("id", savedId);
      if (stampErr) return stampErr;
      pendingRepeatRuleId = null;
      return null;
    } catch (e) {
      return e;
    }
  }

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

  // ---- tool rail ----
  // The three tool icons live in the RAIL SPACE (Stephen, Dec 31, 2026):
  // the 88px strip #app-view's margin reserves at the screen's edge for
  // the Duo's own system rail. The strip is a fixed column painted over
  // that reservation (see .rail in style.css), NOT a column inside the
  // register — the register keeps its full width. The icons sit at the
  // BOTTOM of the strip: the top of the screen can hold the battery and
  // signal icons depending on which side things fall, so the top of
  // the strip stays empty on both sides.
  //
  // Which side the rail space sits on follows the app: the strip is
  // always on the app window's OUTER edge (Stephen's screenshots,
  // Dec 31). In the right half of a split screen the outer edge is the
  // screen's far right; in the left half it is the far left. Full
  // screen and the closed cover put it on the RIGHT (every screenshot;
  // also the standing geometry Stephen confirmed Dec 29), and right is
  // the default below. placeRail resolves 'left' | 'right': a positive
  // LEFT-half verdict sets the rail-left class and the margin and the
  // strip trade sides together (style.css), so the content never
  // slides under the strip; anything else leaves the default right
  // geometry in place.
  //
  // Side detection is a ladder, most trustworthy signal first. A rung
  // answers ONLY on a positive indication of which half the app sits
  // in — anything doubtful returns null and the ladder falls through
  // to the default, never to a guessed left:
  //   1. Window Segments API (getWindowSegments).
  //   2. CSS viewport segments (media query + env() probe).
  //   3. Window position on the screen (proves the right half only;
  //      works in ordinary browser windows — the home-screen app
  //      reports screenX = 0, so there it simply never fires).
  //   4. Default: strip on the right.
  function railSideFromSegments() {
    if (typeof window.getWindowSegments !== "function") return null;
    let segs;
    try {
      segs = window.getWindowSegments();
    } catch (e) {
      return null;
    }
    if (!segs || segs.length < 2) return null;
    const list = Array.prototype.slice.call(segs).sort((a, b) => a.x - b.x);
    const span =
      list[list.length - 1].x + list[list.length - 1].width - list[0].x;
    // A window spanning the whole display is full screen, not a half:
    // the strip sits on the right, as on the cover.
    if (window.innerWidth >= span - 1) return "right";
    // Segments are reported relative to this window's viewport, so the
    // segment the window sits in is the one holding its centre point.
    const cx = window.innerWidth / 2;
    const mine = list.find((s) => cx >= s.x && cx < s.x + s.width);
    if (!mine) return null;
    // A whole segment lying to the left of ours positively puts this
    // window in a right-hand segment: strip on the right (outer edge).
    if (list.some((s) => s.x + s.width <= mine.x + 1)) return "right";
    // A whole segment lying to the right of ours positively puts this
    // window in the left-hand segment: strip on the left (outer edge).
    if (list.some((s) => s.x >= mine.x + mine.width - 1)) return "left";
    // Segments exist but none lies wholly beside ours (e.g. a vertical
    // fold): no positive reading either way.
    return null;
  }

  function railSideFromCssSegments() {
    if (!window.matchMedia) return null;
    if (!window.matchMedia("(horizontal-viewport-segments: 2)").matches)
      return null;
    if (
      !window.CSS ||
      !CSS.supports ||
      !CSS.supports("left: env(viewport-segment-left 0 0)")
    )
      return null;
    const probe = $("seg-probe");
    if (!probe) return null;
    // env(viewport-segment-left N 0) is segment N's left edge measured
    // from this window's left edge, so it goes negative for a segment
    // that sits off to our left.
    const leftOf = (col) => {
      probe.style.left = "env(viewport-segment-left " + col + " 0, 0px)";
      return probe.getBoundingClientRect().left;
    };
    const seg0 = leftOf(0);
    const seg1 = leftOf(1);
    probe.style.left = "0px";
    // Segment 1 starts at or before our left edge while segment 0 lies
    // off to our left: this window IS segment 1 — the right half.
    if (seg1 <= 0 && seg0 < 0) return "right";
    // Segment 1 still ahead of us: we are in segment 0, or spanning.
    if (seg1 > 0) return "left";
    return null;
  }

  function railSideFromWindowPosition() {
    if (!window.screen || typeof window.screenX !== "number" || !window.outerWidth)
      return null;
    const centre = window.screenX + window.outerWidth / 2;
    return centre > window.screen.width / 2 ? "right" : null;
  }

  function placeRail() {
    const side =
      railSideFromSegments() ||
      railSideFromCssSegments() ||
      railSideFromWindowPosition() ||
      "right";
    $("app-view").classList.toggle("rail-left", side === "left");
  }
  window.addEventListener("resize", placeRail);
  window.addEventListener("orientationchange", placeRail);
  placeRail();

  // ---- search ----
  $("rail-search").addEventListener("click", () => {
    const bar = $("searchbar");
    const opening = bar.hidden;
    bar.hidden = !opening;
    $("rail-search").classList.toggle("on", opening);
    if (opening) {
      $("search-input").focus();
    } else {
      $("search-input").value = "";
      searchQuery = "";
      renderRegister();
    }
  });
  $("search-input").addEventListener("input", (ev) => {
    searchQuery = ev.target.value.trim().toLowerCase();
    renderRegister();
  });
  $("search-close").addEventListener("click", () => $("rail-search").click());

  // ---- export: every entry, one CSV, same columns as the final export ----
  function csvCell(v) {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  $("rail-export").addEventListener("click", async () => {
    const btn = $("rail-export");
    if (btn.disabled || !accountId) return;
    btn.disabled = true;
    try {
      const { count, error: countErr } = await db
        .from("entries")
        .select("id", { count: "exact", head: true })
        .eq("account_id", accountId);
      if (countErr) throw countErr;
      const rows = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await db
          .from("entries")
          .select("entry_date, payee, amount, memo, cleared")
          .eq("account_id", accountId)
          .order("entry_date", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        rows.push(...data);
        if (data.length < pageSize) break;
      }
      if (count != null && rows.length !== count) {
        alert(
          `Export stopped: read ${rows.length} of ${count} entries, so the file would not be everything. Try again.`
        );
        return;
      }
      const lines = ["Date,Name,Amount,Check #,Memo,Category,Cleared"];
      for (const r of rows) {
        lines.push(
          [
            r.entry_date,
            csvCell(r.payee),
            Number(r.amount).toFixed(2),
            "",
            csvCell(r.memo || ""),
            "",
            r.cleared ? "Yes" : "No",
          ].join(",")
        );
      }
      const blob = new Blob([lines.join("\n") + "\n"], {
        type: "text/csv",
      });
      const filename = `checkbook-export-${todayLocal()}.csv`;
      // Delivery: hand the file to the iOS share sheet when it can take
      // files (Save to Files / Mail / Messages). An anchor "download" in
      // the home-screen app opens the CSV in the system document viewer,
      // which renders it as a blank black page — from Stephen's seat the
      // export simply didn't work (Dec 31, 2026). Fall back to the
      // anchor download only where share-with-files is unavailable.
      const file = new File([blob], filename, { type: "text/csv" });
      let shared = false;
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          shared = true;
        } catch (shareErr) {
          // Cancelling the share sheet is not an error: stay silent.
          if (shareErr && shareErr.name === "AbortError") return;
          // Any other share failure falls through to the download.
        }
      }
      if (!shared) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      }
    } catch (err) {
      alert("Could not export: " + (err.message || err));
    } finally {
      btn.disabled = false;
    }
  });

  // ---- recurring ----
  const FREQ_LABEL = {
    weekly: "Weekly",
    biweekly: "Every 2 weeks",
    monthly: "Monthly",
  };

  function parseDate(s) {
    const [y, m, d] = String(s).split("-").map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }
  function fmtDate(dt) {
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    return `${dt.getFullYear()}-${m}-${d}`;
  }
  function shortDate(s) {
    return s.slice(5, 7) + "/" + s.slice(8, 10) + "/" + s.slice(2, 4);
  }
  // The k-th occurrence of a rule (k = 0 is the start date). Monthly keeps
  // the start's day of month, clamped to the month's last day, with no
  // drift: every occurrence is computed from the start date itself.
  function occurrenceAt(rule, k) {
    const start = parseDate(rule.start_date);
    if (rule.frequency === "weekly") {
      return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7 * k);
    }
    if (rule.frequency === "biweekly") {
      return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 14 * k);
    }
    const y = start.getFullYear();
    const m = start.getMonth() + k;
    const last = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(start.getDate(), last));
  }
  function horizonDate() {
    const t = new Date();
    const last = new Date(t.getFullYear(), t.getMonth() + 3 + 1, 0).getDate();
    return new Date(t.getFullYear(), t.getMonth() + 3, Math.min(t.getDate(), last));
  }
  // Occurrences after the rule's last_generated (or from its start date)
  // through the horizon, as date objects.
  function dueOccurrences(rule, through) {
    const out = [];
    const after = rule.last_generated || null;
    for (let k = 0; k < 600; k++) {
      const d = occurrenceAt(rule, k);
      if (d > through) break;
      if (!after || fmtDate(d) > after) out.push(d);
    }
    return out;
  }
  function nextOccurrence(rule) {
    const after = rule.last_generated || null;
    for (let k = 0; k < 600; k++) {
      const d = occurrenceAt(rule, k);
      if (!after || fmtDate(d) > after) return d;
    }
    return null;
  }

  async function loadRules() {
    const { data, error } = await db
      .from("recurring_rules")
      .select("id, account_id, name, note, amount, frequency, start_date, last_generated, active")
      .eq("account_id", accountId)
      .order("id");
    if (error) {
      recurringAvailable = false;
      rules = [];
      return false;
    }
    recurringAvailable = true;
    rules = data || [];
    return true;
  }

  // Generate any due occurrences as ordinary uncleared entries and advance
  // each rule's last_generated. Safe to call before the table exists: the
  // rules read fails, nothing is written, and the register loads as before.
  async function generateRecurring() {
    if (!accountId) return;
    if (!(await loadRules())) return;
    const through = horizonDate();
    for (const rule of rules) {
      if (!rule.active) continue;
      const dates = dueOccurrences(rule, through);
      if (!dates.length) continue;
      const rows = dates.map((d) => ({
        account_id: rule.account_id,
        entry_date: fmtDate(d),
        payee: rule.name,
        memo: rule.note || null,
        amount: Number(rule.amount),
        cleared: false,
        recurring_id: rule.id,
        recurring_date: fmtDate(d),
      }));
      const { error: insErr } = await db
        .from("entries")
        .upsert(rows, { onConflict: "recurring_id,recurring_date", ignoreDuplicates: true });
      if (insErr) continue; // unique index is the backstop; retry next open
      const last = fmtDate(dates[dates.length - 1]);
      const { error: upErr } = await db
        .from("recurring_rules")
        .update({ last_generated: last })
        .eq("id", rule.id);
      if (!upErr) rule.last_generated = last;
    }
  }

  const recModal = $("recurring-modal");

  function setRecInOut(isIn) {
    recMoneyIn = isIn;
    $("r-in").classList.toggle("selected", isIn);
    $("r-out").classList.toggle("selected", !isIn);
  }
  $("r-in").addEventListener("click", () => setRecInOut(true));
  $("r-out").addEventListener("click", () => setRecInOut(false));

  function renderRecurringList() {
    const box = $("recurring-list");
    if (recurringAvailable === false) {
      box.innerHTML = '<p class="empty-note">Recurring is not available yet.</p>';
      return;
    }
    if (!rules.length) {
      box.innerHTML = '<p class="empty-note">No recurring entries yet.</p>';
      return;
    }
    box.innerHTML = rules
      .map((r) => {
        const cents = toCents(r.amount);
        const next = nextOccurrence(r);
        return (
          `<div class="rec-row">` +
          `<div class="rec-main"><div class="rec-name">${esc(r.name)}</div>` +
          `<div class="rec-meta">${esc(FREQ_LABEL[r.frequency] || r.frequency)}` +
          (next ? ` · Next ${shortDate(fmtDate(next))}` : "") +
          `</div></div>` +
          `<span class="rec-amount ${cents < 0 ? "out" : "in"}">${fmt(cents)}</span>` +
          `<button type="button" class="rec-del" data-del="${r.id}">Delete</button>` +
          `</div>`
        );
      })
      .join("");
  }

  async function openRecurring() {
    $("recurring-error").textContent = "";
    $("r-start").value = todayLocal();
    recModal.hidden = false;
    syncFormLock();
    await loadRules();
    renderRecurringList();
  }

  $("rail-recurring").addEventListener("click", openRecurring);
  $("recurring-close").addEventListener("click", () => { recModal.hidden = true; syncFormLock(); });
  recModal.addEventListener("click", (ev) => {
    if (ev.target === recModal) { recModal.hidden = true; syncFormLock(); }
  });

  $("recurring-list").addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-del]");
    if (!btn) return;
    const rule = rules.find((r) => r.id === Number(btn.dataset.del));
    if (!rule) return;
    if (!confirm(`Delete the recurring entry "${rule.name}"? Entries already added stay.`)) return;
    const { error } = await db.from("recurring_rules").delete().eq("id", rule.id);
    if (error) {
      alert("Could not delete: " + error.message);
      return;
    }
    rules = rules.filter((r) => r.id !== rule.id);
    renderRecurringList();
  });

  $("recurring-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("recurring-error").textContent = "";
    if (recurringAvailable === false) {
      $("recurring-error").textContent = "Recurring is not available yet.";
      return;
    }
    const amountAbs = Math.abs(Number($("r-amount").value));
    if (!Number.isFinite(amountAbs) || !$("r-name").value.trim()) {
      $("recurring-error").textContent = "Enter a name and an amount.";
      return;
    }
    if (!$("r-start").value) {
      $("recurring-error").textContent = "Pick a start date.";
      return;
    }
    const signed = (recMoneyIn ? amountAbs : -amountAbs).toFixed(2);
    const { error } = await db.from("recurring_rules").insert({
      account_id: accountId,
      name: $("r-name").value.trim(),
      note: $("r-note").value.trim() || null,
      amount: Number(signed),
      frequency: $("r-frequency").value,
      start_date: $("r-start").value,
      active: true,
    });
    if (error) {
      $("recurring-error").textContent = error.message;
      return;
    }
    $("r-name").value = "";
    $("r-note").value = "";
    $("r-amount").value = "";
    // Generate the new rule's occurrences right away, then show both the
    // refreshed list and the entries they added to the register.
    await generateRecurring();
    renderRecurringList();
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
