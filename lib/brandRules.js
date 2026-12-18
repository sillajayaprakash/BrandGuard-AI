'use strict';

const { createClient } = require('@supabase/supabase-js');

function createSupabaseBrandRulesStore(options = {}) {
  const url = options.supabaseUrl || process.env.SUPABASE_URL || '';
  const key = options.serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const clientFactory = options.clientFactory || createClient;
  let client;

  function getClient() {
    if (!url || !key) {
      const error = new Error('Brand rules storage is not configured.');
      error.code = 'BRAND_RULES_STORE_NOT_CONFIGURED';
      throw error;
    }
    if (!client) client = clientFactory(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    return client;
  }

  function unavailable(error) {
    const wrapped = new Error('Brand rules storage is temporarily unavailable.');
    wrapped.code = 'BRAND_RULES_STORE_UNAVAILABLE';
    wrapped.cause = error;
    return wrapped;
  }

  async function get(userId, presetId) {
    try {
      const { data, error } = await getClient()
        .from('brandguard_rules')
        .select('rules,updated_at')
        .eq('owner_id', userId)
        .eq('preset_id', presetId)
        .maybeSingle();
      if (error) throw error;
      return data ? { rules: data.rules, updatedAt: data.updated_at } : null;
    } catch (error) {
      if (error.code === 'BRAND_RULES_STORE_NOT_CONFIGURED') throw error;
      throw unavailable(error);
    }
  }

  async function save(userId, presetId, rules) {
    try {
      const row = { owner_id: userId, preset_id: presetId, rules };
      const { data, error } = await getClient()
        .from('brandguard_rules')
        .upsert(row, { onConflict: 'owner_id,preset_id' })
        .select('rules,updated_at')
        .single();
      if (error) throw error;
      return { rules: data.rules, updatedAt: data.updated_at };
    } catch (error) {
      if (error.code === 'BRAND_RULES_STORE_NOT_CONFIGURED') throw error;
      throw unavailable(error);
    }
  }

  async function remove(userId, presetId) {
    try {
      const { error } = await getClient()
        .from('brandguard_rules')
        .delete()
        .eq('owner_id', userId)
        .eq('preset_id', presetId);
      if (error) throw error;
      return true;
    } catch (error) {
      if (error.code === 'BRAND_RULES_STORE_NOT_CONFIGURED') throw error;
      throw unavailable(error);
    }
  }

  return { get, save, remove };
}

module.exports = { createSupabaseBrandRulesStore };
