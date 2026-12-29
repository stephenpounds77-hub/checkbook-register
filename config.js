// Checkbook Register — Supabase connection settings.
// Fill these two values in at deploy time (see README.md):
//   Supabase dashboard -> Project Settings -> API
// The anon key is safe to ship in this file: row-level security in
// schema.sql means it can do nothing without Stephen's signed-in session.
window.CHECKBOOK_CONFIG = {
  SUPABASE_URL: "https://trcrlizaciirlsvwbvdt.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRyY3JsaXphY2lpcmxzdndidmR0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg1NzQ2OTYsImV4cCI6MjExNDE1MDY5Nn0.hUNrdC7sDvzlK3Ova6-n2dDmIWkjsUTLkiEwp9pqKRA",
};
