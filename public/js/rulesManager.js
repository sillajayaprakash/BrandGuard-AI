/**
 * BrandGuard AI - Brand Rules Manager
 * Handles editable brand governance rules, presets, and rule persistence.
 */

window.BrandRulesManager = (function () {
  const STORAGE_KEY = 'brandguard_custom_rules_v1';
  let activePresetKey = 'apexTech';
  let activeRules = null;
  let currentOwnerId = null;
  let activeScopeKey = null;
  const initializedScopes = new Set();
  const initializationPromises = new Map();

  /**
   * Clone a preset from PRESETS deep copy
   */
  function clonePreset(presetKey) {
    const source = (window.PRESETS && window.PRESETS[presetKey]) || {};
    return JSON.parse(JSON.stringify(source));
  }

  /**
   * Initialize rules from localStorage or fallback to default preset
   */
  function init(presetKey = 'apexTech', ownerId = currentOwnerId) {
    activePresetKey = presetKey;
    currentOwnerId = ownerId || null;
    const scopeKey = currentOwnerId ? `${STORAGE_KEY}_${currentOwnerId}_${presetKey}` : `${STORAGE_KEY}_${presetKey}`;
    if (initializedScopes.has(scopeKey) && activeScopeKey === scopeKey) return Promise.resolve(activeRules);
    if (initializationPromises.has(scopeKey)) return initializationPromises.get(scopeKey);
    activeScopeKey = scopeKey;
    const saved = localStorage.getItem(scopeKey);
    if (saved) {
      try {
        activeRules = JSON.parse(saved);
      } catch {
        activeRules = clonePreset(presetKey);
      }
    } else {
      activeRules = clonePreset(presetKey);
    }
    const initialization = (async () => {
      let synchronized = !window.BrandGuardAuth;
      if (window.BrandGuardAuth) {
        try {
          const response = await window.BrandGuardAuth.apiFetch(`/api/brand-rules?presetId=${encodeURIComponent(presetKey)}`);
          const result = await response.json().catch(() => ({}));
          synchronized = response.ok;
          if (response.ok && result.rules && activeScopeKey === scopeKey) {
            activeRules = result.rules;
            localStorage.setItem(scopeKey, JSON.stringify(activeRules));
          } else if (!response.ok) {
            console.warn('[BrandGuard] Server brand rules unavailable; using local rules.');
          }
        } catch (error) {
          console.warn('[BrandGuard] Could not synchronize brand rules.', error);
        }
      }
      if (synchronized) initializedScopes.add(scopeKey);
      return activeScopeKey === scopeKey ? activeRules : null;
    })().finally(() => initializationPromises.delete(scopeKey));
    initializationPromises.set(scopeKey, initialization);
    return initialization;
  }

  function getActiveRules() {
    if (!activeRules) {
      init(activePresetKey);
    }
    return activeRules;
  }

  function getActivePresetKey() {
    return activePresetKey;
  }

  function setPreset(presetKey) {
    activePresetKey = presetKey;
    init(presetKey, currentOwnerId);
  }

  async function save() {
    if (activeRules) {
      const scopeKey = currentOwnerId
        ? `${STORAGE_KEY}_${currentOwnerId}_${activePresetKey}`
        : `${STORAGE_KEY}_${activePresetKey}`;
      localStorage.setItem(scopeKey, JSON.stringify(activeRules));
      if (window.BrandGuardAuth) {
        try {
          const response = await window.BrandGuardAuth.apiFetch('/api/brand-rules', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ presetId: activePresetKey, rules: activeRules })
          });
          if (!response.ok) {
            const result = await response.json().catch(() => ({}));
            const reason = typeof result.error === 'string' ? result.error : 'The server rejected the update.';
            console.error(`[BrandGuard] Brand rules are saved locally, but server persistence failed (HTTP ${response.status}): ${reason}`);
            return false;
          }
          return true;
        } catch (error) {
          console.error(`[BrandGuard] Brand rules are saved locally, but server persistence failed: ${error?.message || 'Network error.'}`);
          return false;
        }
      }
    }
    return true;
  }

  function resetToPresetDefaults() {
    activeRules = clonePreset(activePresetKey);
    save();
    return activeRules;
  }

  function clearOwnerState(ownerId = null) {
    activeRules = null;
    activeScopeKey = null;
    if (!ownerId) currentOwnerId = null;
  }

  // --- CRUD Operations ---

  function addForbiddenPhrase(phrase, severity, explanation, suggested) {
    if (!activeRules.forbiddenPhrases) activeRules.forbiddenPhrases = [];
    const newRule = {
      id: `fp_${Date.now()}`,
      phrase: phrase.trim(),
      severity: severity || 'warning',
      explanation: explanation || `Prohibited in ${activeRules.name || 'brand'} guidelines.`,
      suggested: suggested ? suggested.trim() : null,
      disabled: false
    };
    activeRules.forbiddenPhrases.unshift(newRule);
    save();
    return newRule;
  }

  function addUnsupportedClaim(pattern, severity, explanation, suggested) {
    if (!activeRules.unsupportedClaims) activeRules.unsupportedClaims = [];
    const newRule = {
      id: `uc_${Date.now()}`,
      pattern: pattern.trim(),
      severity: severity || 'critical',
      explanation: explanation || 'Unsubstantiated claim requires documented verification.',
      suggested: suggested ? suggested.trim() : null,
      disabled: false
    };
    activeRules.unsupportedClaims.unshift(newRule);
    save();
    return newRule;
  }

  function addPreferredPhrase(phrase, preferred) {
    if (!activeRules.preferredPhrases) activeRules.preferredPhrases = [];
    const newRule = {
      id: `pp_${Date.now()}`,
      phrase: phrase.trim(),
      preferred: preferred.trim(),
      disabled: false
    };
    activeRules.preferredPhrases.unshift(newRule);
    save();
    return newRule;
  }

  function toggleRule(type, ruleId, disabledState) {
    let list = [];
    if (type === 'forbidden') list = activeRules.forbiddenPhrases;
    else if (type === 'claims') list = activeRules.unsupportedClaims;
    else if (type === 'preferred') list = activeRules.preferredPhrases;

    const rule = list.find(r => r.id === ruleId);
    if (rule) {
      rule.disabled = disabledState !== undefined ? disabledState : !rule.disabled;
      save();
    }
  }

  function deleteRule(type, ruleId) {
    if (type === 'forbidden' && activeRules.forbiddenPhrases) {
      activeRules.forbiddenPhrases = activeRules.forbiddenPhrases.filter(r => r.id !== ruleId);
    } else if (type === 'claims' && activeRules.unsupportedClaims) {
      activeRules.unsupportedClaims = activeRules.unsupportedClaims.filter(r => r.id !== ruleId);
    } else if (type === 'preferred' && activeRules.preferredPhrases) {
      activeRules.preferredPhrases = activeRules.preferredPhrases.filter(r => r.id !== ruleId);
    }
    save();
  }

  function updateToneSettings(settings) {
    if (!activeRules.toneRules) activeRules.toneRules = {};
    Object.assign(activeRules.toneRules, settings);
    save();
  }

  function getRuleCount() {
    const rules = getActiveRules();
    const fpCount = (rules.forbiddenPhrases || []).length;
    const ucCount = (rules.unsupportedClaims || []).length;
    const ppCount = (rules.preferredPhrases || []).length;
    return fpCount + ucCount + ppCount;
  }

  return {
    init,
    getActiveRules,
    getActivePresetKey,
    setPreset,
    resetToPresetDefaults,
    clearOwnerState,
    addForbiddenPhrase,
    addUnsupportedClaim,
    addPreferredPhrase,
    toggleRule,
    deleteRule,
    updateToneSettings,
    getRuleCount
  };
})();

