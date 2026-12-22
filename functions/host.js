
const baseWaitForEventContinue = waitForEventContinue;
const baseShowEventResult = showEventResult;
let mainGameStatePanelRefreshInFlight = false;

function eventCardRequiresManualContinue(card) {
  if (!card) return false;
  return card.waitOnly === true || card.requireManualContinue === true || card.manualContinueRequired === true || card.waitForContinue === true;
}

showEventResult = function showEventResultWithoutWaitCardWarnings(text) {
  const message = String(text || "");
  if (eventCardRequiresManualContinue(activeRoundEvent) && message.startsWith("This card has no parsed effects.")) {
    if (eventResult) eventResult.textContent = "";
    return;
  }
  return baseShowEventResult(text);
};

waitForEventContinue = function waitForEventContinueWithManualCards(ms, options = {}) {
  const card = options?.card || activeRoundEvent || null;
  if (!eventCardRequiresManualContinue(card)) return baseWaitForEventContinue(ms);

  return new Promise(resolve => {
    if (!eventContinueBtn) {
      resolve();
      return;
    }

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      eventContinueBtn.onclick = null;
      eventContinueBtn.hidden = true;
      resolve();
    };

    eventPickerLine.textContent = "Waiting for Continue...";
    eventContinueBtn.hidden = false;
    eventContinueBtn.onclick = finish;
  });
};

function refreshMainGameStatePanel() {
  if (mainGameStatePanelRefreshInFlight || typeof loadPlayerObjectivePanel !== "function") return;

  const objectivePanel = document.getElementById("objectivePanelBody");
  const activeElement = document.activeElement;
  if (
    objectivePanel &&
    activeElement &&
    objectivePanel.contains(activeElement) &&
    ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(activeElement.tagName)
  ) {
    return;
  }

  mainGameStatePanelRefreshInFlight = true;
  Promise.resolve(loadPlayerObjectivePanel())
    .catch(() => {})
    .finally(() => { mainGameStatePanelRefreshInFlight = false; });
}

function markRoundModifierConsumed(roundState, mod, reason = "used") {
  if (!roundState || !mod?.id) return;
  if (!roundState.consumedModifierIds) roundState.consumedModifierIds = new Set();
  roundState.consumedModifierIds.add(String(mod.id));
  mod.consumedReason = reason;
}

// Tokens are not used up when their output failed. Effects for the whole round are used up as soon as
// one player was hit; effects for one player stay available when that player's output failed.
function consumedRoundModifierIds(roundState) {
  const mods = new Map((roundState?.pendingRoundModifiers || []).map(mod => [String(mod.id), mod]));
  return Array.from(roundState?.consumedModifierIds || []).filter(id => {
    const mod = mods.get(id);
    if (mod?.consumedReason === "player eliminated") return true;
    if (roundState.outputFailed) return false;
    if (!mod || mod.type === "chaosNextRound") return true;
    const affectedPlayerId = mod.type === "bodyguardNextRound" ? mod.bodyguardPlayerId
      : mod.type === "volunteerNextRound" ? mod.playerId : mod.targetPlayerId;
    return !roundState.failedTargetIds?.has(String(affectedPlayerId || ""));
  });
}

// Discard instead of keeping it queued, so it cannot hit the player right after they rejoin.
function discardModifierForEliminatedPlayer(roundState, mod, playerId) {
  markRoundModifierConsumed(roundState, mod, "player eliminated");
  log(`Pending ${mod.type} ignored: ${getShockerName(playerId, playerId)} is eliminated.`);
}

function applyPendingModifiersBeforeTarget(roundState) {
  const mods = roundState.pendingRoundModifiers || [];
  roundState.bodyguardRedirects = new Map();
  for (const mod of mods) {
    if (mod.type === "bodyguardNextRound" && mod.targetPlayerId && mod.bodyguardPlayerId) {
      const protectedId = String(mod.targetPlayerId);
      const bodyguardId = String(mod.bodyguardPlayerId);
      const protectedPlayer = getShockerById(protectedId);
      const bodyguard = getActivePlayerById(bodyguardId);
      if (protectedPlayer && bodyguard && protectedId !== bodyguardId) {
        roundState.bodyguardRedirects.set(protectedId, { protectedId, bodyguardId, protectedPlayer, bodyguard, modifierId: mod.id });
        log(`Pending modifier: ${bodyguard.name} is bodyguarding ${protectedPlayer.name}.`);
      }
    }
    if (mod.type === "shieldNextRound" && mod.targetPlayerId) {
      // Always used up after this round, also when it did not have to block anything.
      roundState.excludeTargetIds.add(String(mod.targetPlayerId));
      roundState.shieldedPlayerIds.add(String(mod.targetPlayerId));
      markRoundModifierConsumed(roundState, mod, "shield applied");
      log(`Pending modifier: ${getShockerName(mod.targetPlayerId, mod.targetPlayerId)} is shielded this round.`);
    }
    if (mod.type === "immunityNextRound" && mod.targetPlayerId) {
      roundState.immunePlayerIds.add(String(mod.targetPlayerId));
      log(`Pending modifier: ${getShockerName(mod.targetPlayerId, mod.targetPlayerId)} has immunity this round.`);
    }
    if (mod.type === "forcedDoubleShockNextRound" && mod.targetPlayerId) {
      roundState.forcedDoubleShockTargetIds = roundState.forcedDoubleShockTargetIds || new Set();
      roundState.forcedDoubleShockTargetIds.add(String(mod.targetPlayerId));
      log(`Pending modifier: forced double shock armed for ${getShockerName(mod.targetPlayerId, mod.targetPlayerId)}.`);
    }
    if (mod.type === "volunteerNextRound" && mod.playerId) {
      const volunteer = getActivePlayerById(mod.playerId);
      if (!volunteer && isPlayerEliminated(mod.playerId)) {
        discardModifierForEliminatedPlayer(roundState, mod, mod.playerId);
      } else if (volunteer) {
        roundState.extraTargets.push(volunteer);
        markRoundModifierConsumed(roundState, mod, "volunteer applied");
      }
    }

    if (mod.type === "guaranteedPickNextRound" && mod.targetPlayerId) {
      const guaranteed = getActivePlayerById(mod.targetPlayerId);
      if (!guaranteed && isPlayerEliminated(mod.targetPlayerId)) {
        discardModifierForEliminatedPlayer(roundState, mod, mod.targetPlayerId);
      } else if (guaranteed && !roundState.guaranteedTargets.some(s => String(s.id) === String(guaranteed.id))) {
        roundState.guaranteedTargets.push(guaranteed);
        markRoundModifierConsumed(roundState, mod, "guaranteed pick applied");
        log(`Guaranteed pick active: ${guaranteed.name} will be included this round.`);
      }
    }
    if (mod.type === "chaosNextRound") {
      roundState.equalFateWeights = true;
      roundState.disableTargetTypes = roundState.disableTargetTypes || new Set();
      roundState.disableTargetTypes.add("safe");
      roundState.targetMultipliers.push({ targetType: "all", multiplier: 80 });
      roundState.forceEqualTargetWeights = true;
      markRoundModifierConsumed(roundState, mod, "chaos applied");
      log(`Chaos token activated by ${getShockerName(mod.playerId, "a player")}.`);
    }
    if (Number(mod.targetWeightMultiplier || 1) !== 1 && mod.targetPlayerId) {
      roundState.targetMultipliers.push({ targetId: String(mod.targetPlayerId), multiplier: Number(mod.targetWeightMultiplier) });
      log(`Pending modifier: target weight x${Number(mod.targetWeightMultiplier)} for ${getShockerName(mod.targetPlayerId, mod.targetPlayerId)}.`);
    }
  }

  if (roundState.guaranteedTargets?.length) {
    const guaranteed = Array.from(new Map(roundState.guaranteedTargets.map(s => [String(s.id), s])).values());
    if (roundState.forcedTarget?.type === "all") {
      log("Guaranteed picks are included by SHOCK ALL.");
    } else if (roundState.forcedTarget?.type === "player" && roundState.forcedTarget.shocker) {
      const combined = Array.from(new Map([roundState.forcedTarget.shocker, ...guaranteed].map(s => [String(s.id), s])).values());
      roundState.forcedTarget = { type: combined.length > 1 ? "multi" : "player", label: combined.map(s => s.name).join(" + "), shocker: combined[0], shockers: combined, weight: 1 };
    } else {
      roundState.forcedTarget = { type: guaranteed.length > 1 ? "multi" : "player", label: guaranteed.map(s => s.name).join(" + "), shocker: guaranteed[0], shockers: guaranteed, weight: 1 };
    }
  }
}

function applyPendingModifiersAfterTarget(roundState, targetPicked, targets) {
  const mods = roundState.pendingRoundModifiers || [];
  targets = Array.from(new Map((targets || []).filter(Boolean).map(t => [t.id, t])).values());
  for (const mod of mods) {
    if (mod.type === "bodyguardNextRound") {
      const protectedId = String(mod.targetPlayerId || "");
      const bodyguard = getActivePlayerById(mod.bodyguardPlayerId);
      const protectedPlayer = getShockerById(protectedId);
      const selectedProtected = targets.some(t => String(t.id) === protectedId);
      const alreadyRedirected = targetPicked?.bodyguardRedirect && String(targetPicked?.originalShocker?.id || "") === protectedId;
      if (bodyguard && selectedProtected) {
        targets = targets.filter(t => String(t.id) !== protectedId);
        if (!targets.some(t => String(t.id) === String(bodyguard.id))) targets.push(bodyguard);
        const redirectInfo = { bodyguardRedirect: true, originalShocker: protectedPlayer, bodyguardShocker: bodyguard };
        targetPicked = targetPicked?.type === "all"
          ? { ...targetPicked, ...redirectInfo }
          : { type: "player", label: protectedPlayer?.name || targetPicked?.label || "Protected", shocker: protectedPlayer || targetPicked?.shocker, weight: 1, ...redirectInfo };
        markRoundModifierConsumed(roundState, mod, "bodyguard redirected");
        log(`${bodyguard.name} bodyguards ${protectedPlayer?.name || protectedId}.`);
      } else if (alreadyRedirected && bodyguard) {
        targets = [bodyguard];
        markRoundModifierConsumed(roundState, mod, "bodyguard redirected");
        log(`${bodyguard.name} bodyguards ${protectedPlayer?.name || protectedId}.`);
      }
    }
  }
  return { targetPicked, targets };
}

function protectedPlayerIds(roundState) {
  return [...new Set([...roundState.shieldedPlayerIds, ...roundState.immunePlayerIds])];
}

// Shield goes first, so an Immunity token is only used up when it really blocked something.
function useProtection(roundState, playerId) {
  const id = String(playerId);
  if (roundState.shieldedPlayerIds.has(id)) {
    log(`Shield protected ${getShockerName(id, id)}.`);
    return "SHIELD";
  }
  const immunity = (roundState.pendingRoundModifiers || []).find(mod => mod.type === "immunityNextRound" && String(mod.targetPlayerId) === id);
  if (!roundState.consumedModifierIds.has(String(immunity?.id))) {
    markRoundModifierConsumed(roundState, immunity, "immunity applied");
    log(`Immunity protected ${getShockerName(id, id)}.`);
  }
  return "IMMUNITY";
}

// Protection works on the final targets, so it does not matter which card, token or wheel picked them.
function removeProtectedTargets(roundState, targets) {
  const protectedIds = new Set(protectedPlayerIds(roundState));
  const labels = targets.filter(target => protectedIds.has(String(target.id))).map(target => useProtection(roundState, target.id));
  return { targets: targets.filter(target => !protectedIds.has(String(target.id))), label: labels.includes("SHIELD") ? "SHIELD" : "IMMUNITY" };
}

// Runs once the final targets are known. These effects belong to one player, not to the whole round.
function applyPlayerValueModifiers(roundState, targets) {
  roundState.playerEffects = new Map();
  for (const mod of roundState.pendingRoundModifiers || []) {
    const protects = mod.type === "mercyNextRound" || mod.type === "blessingNextRound";
    if (!protects && mod.type !== "curseNextRound") continue;
    const player = targets.find(target => String(target.id) === String(mod.targetPlayerId));
    if (!player) continue;
    const effect = roundState.playerEffects.get(String(player.id)) || { offset: 0, cap: null };
    if (protects) {
      const cap = normalizeFateCap(mod.capFateMax || "low");
      if (cap !== null) effect.cap = effect.cap === null ? cap : Math.min(effect.cap, cap);
      effect.offset += Number(mod.valueOffset || 0);
    } else {
      effect.offset += Number(mod.valueOffset || 10);
    }
    roundState.playerEffects.set(String(player.id), effect);
    markRoundModifierConsumed(roundState, mod, protects ? "blessing/mercy applied" : "curse applied");
    log(`${protects ? "Blessing/Mercy" : "Curse"} applied to ${player.name}.`);
  }
  // With one target, the fate wheel can show the lower range as well.
  roundState.wheelCap = targets.length === 1 ? roundState.playerEffects.get(String(targets[0].id))?.cap ?? null : null;
}

// A cap is a hard limit, so it is applied after every multiplier and offset.
function finalValueForPlayer(roundState, rolledValue, playerId) {
  if (!(rolledValue > 0)) return 0;
  const effect = roundState.playerEffects?.get(String(playerId));
  const limits = [Math.min(100, Number(config?.safety?.serverMaxShockIntensity ?? 99)), roundState.capFateMax, effect?.cap]
    .filter(limit => limit !== null && limit !== undefined);
  const value = Math.round(rolledValue * Number(roundState.valueMultiplier || 1) + Number(roundState.valueOffset || 0) + Number(effect?.offset || 0));
  return Math.min(Math.max(1, value), Math.max(0, Math.min(...limits)));
}

// The server stores the pause, so a reloaded page follows it too. A pause only blocks new rounds.
function syncHostPause(paused) {
  if (paused === hostSpinPaused) return;
  hostSpinPaused = paused;
  log(paused ? "Host paused the game. A running round will finish." : "Host resumed the game.");
  if (!roundInProgress) setMainResult(paused ? "Paused by host" : "Ready");
}

async function pollHostSpinnerCommands() {
  try {
    const res = await fetch("/api/host/spinner-commands", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) return;
    syncHostPause(data.hostPaused === true);
    for (const cmd of data.commands || []) {
      if (cmd.command === "spin") {
        log("Host command: spin requested.");
        if (canStartRound() && !hostSpinPaused) spinRound();
        else log("Host spin ignored: a round is running, the game is paused or there are no active players.");
      }
    }
    refreshMainGameStatePanel();
  } catch {}
}

function startHostCommandPolling() {
  if (hostCommandPollTimer) return;
  hostCommandPollTimer = setInterval(pollHostSpinnerCommands, 1000);
}

const OSR_DEFAULTS = {
  targetWheel: { playerWeight: 100, safeWeight: 40, shockAllWeight: 20 },
  game: { hiddenDoubleHitChancePercent: 15 },
  eventCards: { enabled: true, chancePercent: 45, displayDurationMs: 7000 }
};

const baseApplyConfigToFormForDefaults = applyConfigToForm;
applyConfigToForm = function applyConfigToFormWithAlignedFallbacks() {
  baseApplyConfigToFormForDefaults();
  document.getElementById("playerWeight").value = config.targetWheel?.playerWeight ?? OSR_DEFAULTS.targetWheel.playerWeight;
  document.getElementById("safeWeight").value = config.targetWheel?.safeWeight ?? OSR_DEFAULTS.targetWheel.safeWeight;
  document.getElementById("shockAllWeight").value = config.targetWheel?.shockAllWeight ?? OSR_DEFAULTS.targetWheel.shockAllWeight;
  document.getElementById("doubleHitChance").value = config.game?.hiddenDoubleHitChancePercent ?? OSR_DEFAULTS.game.hiddenDoubleHitChancePercent;
  const eventDefaults = OSR_DEFAULTS.eventCards;
  const effectiveEventCards = {
    enabled: config.eventCards?.enabled ?? eventCardsConfig?.enabled ?? eventDefaults.enabled,
    chancePercent: config.eventCards?.chancePercent ?? eventCardsConfig?.chancePercent ?? eventDefaults.chancePercent,
    displayDurationMs: config.eventCards?.displayDurationMs ?? eventCardsConfig?.displayDurationMs ?? eventDefaults.displayDurationMs
  };
  document.getElementById("eventCardsEnabled").value = effectiveEventCards.enabled ? "on" : "off";
  document.getElementById("eventCardChance").value = effectiveEventCards.chancePercent;
  document.getElementById("eventCardDisplayMs").value = effectiveEventCards.displayDurationMs;
};

const baseCollectFormToConfigForDefaults = collectFormToConfig;
collectFormToConfig = function collectFormToConfigWithAlignedFallbacks() {
  baseCollectFormToConfigForDefaults();
  config.targetWheel.playerWeight = num("playerWeight", OSR_DEFAULTS.targetWheel.playerWeight);
  config.targetWheel.safeWeight = num("safeWeight", OSR_DEFAULTS.targetWheel.safeWeight);
  config.targetWheel.shockAllWeight = num("shockAllWeight", OSR_DEFAULTS.targetWheel.shockAllWeight);
  config.game.hiddenDoubleHitChancePercent = num("doubleHitChance", OSR_DEFAULTS.game.hiddenDoubleHitChancePercent);
  config.eventCards.chancePercent = Math.max(0, Math.min(100, num("eventCardChance", OSR_DEFAULTS.eventCards.chancePercent)));
  config.eventCards.displayDurationMs = Math.max(0, numberWithDefault(document.getElementById("eventCardDisplayMs")?.value, config.eventCards.displayDurationMs ?? OSR_DEFAULTS.eventCards.displayDurationMs));
  updateConfigPreview(false);
  return config;
};

getEventRuntimeConfig = function getEventRuntimeConfigWithAlignedFallbacks() {
  const displayDurationMs = Math.max(0, numberWithDefault(config?.eventCards?.displayDurationMs ?? eventCardsConfig?.displayDurationMs, OSR_DEFAULTS.eventCards.displayDurationMs));
  return {
    enabled: Boolean(config?.eventCards?.enabled ?? eventCardsConfig?.enabled ?? OSR_DEFAULTS.eventCards.enabled) && eventCardsConfig?.enabled !== false,
    chancePercent: Math.max(0, Math.min(100, numberWithDefault(config?.eventCards?.chancePercent ?? eventCardsConfig?.chancePercent, OSR_DEFAULTS.eventCards.chancePercent))),
    displayDurationMs,
    cards: (eventCardsConfig?.cards || []).filter(c => c && c.enabled !== false)
  };
};

getTriggeredEventDisplayDuration = function getTriggeredEventDisplayDurationWithAlignedFallbacks(card) {
  const ec = getEventRuntimeConfig();
  const raw = card?.displayDurationMs ?? card?.durationMs ?? card?.displayMs ?? ec.displayDurationMs;
  const parsed = Math.max(0, numberWithDefault(raw, ec.displayDurationMs || OSR_DEFAULTS.eventCards.displayDurationMs));
  return Math.max(1200, parsed || OSR_DEFAULTS.eventCards.displayDurationMs);
};
