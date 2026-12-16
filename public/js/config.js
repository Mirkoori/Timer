// config.js — collegamento cloud (Supabase Realtime). Le chiavi qui sono PUBBLICHE per progetto:
// servono solo a collegarsi ai canali "Broadcast"; non danno accesso alle tabelle (protette da RLS).
// Per spegnere la modalità cloud basta mettere CLOUD = null.
export const CLOUD = {
  url: 'https://dbstgkxqnzbaxxxdgqum.supabase.co',
  key: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRic3Rna3hxbnpiYXh4eGRncXVtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTIyMzY0MzgsImV4cCI6MjEwNzgxMjQzOH0.RfwSdmeNeENt1ZwYcRJcc7TjjnfdtnghSDzn4bZwf5s',
};
