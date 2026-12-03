// Interroge la base tous les 3 jours pour que Supabase ne mette pas le projet gratuit en pause
// (pause après 7 jours sans activité, par exemple pendant une fermeture du bar).
export default {
  async scheduled(_event, env) {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/ardoise_records?select=id&limit=1`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` },
    });
    if (!r.ok) throw new Error(`Supabase a répondu ${r.status}`);
  },
};
