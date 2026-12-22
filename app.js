let config = null;
let shockers = [];
let configuredPlayers = null;
let eliminated = new Set();
let targetRotation = 0;
let fateRotation = 0;
let roundNumber = 0;
let setupCompleted = false;
let fateDeck = [];
let eventCardsConfig = { enabled: false, cards: [] };
let activeRoundEvent = null;
let lastShockedTargets = [];
let lastSelectedTargets = [];
let lastTargetPicked = null;
let playerStats = {};
let playerMultipliers = {};
let sessionSaveEnabled = false;
let hostSpinPaused = false;
let roundInProgress = false;
let hostCommandPollTimer = null;
let sessionSaveTimer = null;
let outputCancellationVersion = 0;

function assertRoundOutputActive(version) {
  if (version !== outputCancellationVersion) throw new Error("Round cancelled by Stop All");
}

const targetWheel = document.getElementById("targetWheel");
const fateWheel = document.getElementById("fateWheel");
const targetResult = document.getElementById("targetResult");
const fateResult = document.getElementById("fateResult");
const mainResult = document.getElementById("mainResult");
const playersDiv = document.getElementById("players");
const spinBtn = document.getElementById("spinBtn");
const eventOverlay = document.getElementById("eventOverlay");
const eventCardBox = document.getElementById("eventCardBox");
const eventTitle = document.getElementById("eventTitle");
const eventDescription = document.getElementById("eventDescription");
const eventPickerLine = document.getElementById("eventPickerLine");
const eventOptions = document.getElementById("eventOptions");
const eventResult = document.getElementById("eventResult");
const eventContinueBtn = document.getElementById("eventContinueBtn");


function eventHits(roundState, delivery) {
  const appliedById = {};
  const hitPlayers = [];
  for (const item of delivery.players) {
    const player = getShockerById(item.playerId);
    if (!player) continue;
    // A vibe counts as 0, like in a normal round. An accepted shock always counts as at least 1.
    appliedById[player.id] = item.shocked ? Math.max(1, Math.round(item.appliedValue)) : 0;
    hitPlayers.push(player);
  }
  for (const item of delivery.failures) {
    if (!Object.hasOwn(appliedById, item.playerId)) roundState.failedTargetIds.add(String(item.playerId));
  }
  return { appliedById, hitPlayers };
}

async function endRoundWithoutHit(roundState) {
  if (roundState.outputFailed) {
    fateResult.textContent = "Output failed.";
    setMainResult("No device responded - round does not count.");
    log(`Round ${roundNumber}: does not count because no device responded. Tokens and effects are kept.`);
    roundNumber = Math.max(0, roundNumber - 1);
  } else {
    targetResult.textContent = "No active target";
    fateResult.textContent = "No output sent.";
    setMainResult("No active target - round ended without output.", "safe");
    log(`Round ${roundNumber}: ended without output because no active target remained.`);
    lastSelectedTargets = [];
    lastTargetPicked = null;
  }
  updateStats();
  await consumeRoundModifiers(consumedRoundModifierIds(roundState));
  saveSessionState("round ended without a hit");
}

async function endProtectedRound(roundState, label) {
  targetResult.textContent = label;
  fateResult.textContent = "No output sent.";
  setMainResult(`${label} - Hit ignored.`, "safe");
  lastSelectedTargets = [];
  lastTargetPicked = { type: "safe", label };
  await consumeRoundModifiers(consumedRoundModifierIds(roundState));
  await postRoundResult({ roundNumber, eventId: roundState.card?.id || null, eventTitle: roundState.card?.title || null, resultType: label.toLowerCase(), targets: [] });
  saveSessionState("round blocked by protection");
}

async function spinRound() {
  // The button is only a hint. This flag is what prevents overlapping rounds.
  if (roundInProgress) {
    log("Spin ignored: a round is already running.");
    return;
  }
  if (hostSpinPaused) {
    log("Spin blocked: host pause is active.");
    setMainResult("Paused by host");
    return;
  }
  collectFormToConfig();

  roundInProgress = true;
  updateSpinButton();
  clearOutputFailures();
  fateDeck = document.getElementById("noRepeatMode").value === "on" ? fateDeck : [];
  setMainResult("Checking for event card...");
  fateResult.textContent = "Waiting...";
  roundNumber++;
  const cancellationVersion = outputCancellationVersion;
  let outputRunToken = null;

  try {
    outputRunToken = await beginOutputRun();
    assertRoundOutputActive(cancellationVersion);
    let serverPendingRoundModifiers = [];
    try {
      const serverState = await getServerSessionState();
      addServerEliminations(serverState);
      serverPendingRoundModifiers = Array.isArray(serverState.pendingRoundModifiers) ? serverState.pendingRoundModifiers : [];
    } catch (err) {
      log(`Pending modifier load skipped: ${err.message}`);
    }
    let roundState = await runPreRoundEvent(serverPendingRoundModifiers);
    assertRoundOutputActive(cancellationVersion);
    roundState.pendingRoundModifiers = serverPendingRoundModifiers;
    applyPendingModifiersBeforeTarget(roundState);
    const targetSegments = buildTargetSegmentsForRound(roundState);
    if (!targetSegments.length && !roundState.forcedTarget && roundState.shieldedPlayerIds.size) return await endProtectedRound(roundState, "SHIELD");
    if (!targetSegments.length && !roundState.forcedTarget) {
      roundNumber = Math.max(0, roundNumber - 1);
      targetResult.textContent = "No eligible targets";
      fateResult.textContent = "Round aborted.";
      setMainResult("No eligible targets - round aborted.", "safe");
      log("Round aborted: no eligible targets after filters/modifiers.");
      redrawAllWheels();
      saveSessionState("round aborted - no eligible targets");
      clearActiveEventCardPanel("Round aborted.");
      return;
    }

    redrawAllWheels();
    drawCanvasWheel(targetWheel, targetSegments, "target");

    let targetPicked = roundState.forcedTarget || weightedPick(targetSegments);

    if (roundState.forcedTarget) {
      targetResult.textContent = targetPicked.type === "all"
        ? "ALL manually selected"
        : `${(targetPicked.shockers || [targetPicked.shocker]).filter(Boolean).map(s => s.name).join(" + ")} manually selected`;
      setMainResult(targetResult.textContent, targetPicked.type === "all" ? "all" : "hit");
    } else {
      spinWheelToSegment(targetWheel, targetSegments, targetPicked, "target");
      targetResult.textContent = "Spinning target...";
      setMainResult("Target spinning...");
      await sleep(config?.ui?.wheelSpinMs ?? 4200);
      assertRoundOutputActive(cancellationVersion);
    }

    if (targetPicked.type === "virtual") {
      const virtualName = targetPicked.virtualName || targetPicked.name || targetPicked.label || "Virtual target";
      const resultText = targetPicked.resultText || `${virtualName} was selected. No real player is affected.`;
      targetResult.textContent = virtualName;
      fateResult.textContent = "No fate spin.";
      setMainResult(resultText, "safe");
      log(`Round ${roundNumber}: ${resultText}`);
      lastSelectedTargets = [];
      lastTargetPicked = targetPicked;
      renderPlayers();
      updateStats();
      await consumeRoundModifiers(consumedRoundModifierIds(roundState));
      await postRoundResult({
        roundNumber,
        eventId: roundState.card?.id || null,
        eventTitle: roundState.card?.title || null,
        resultType: "virtual",
        targets: [],
        virtualTarget: {
          id: targetPicked.virtualId || null,
          name: virtualName,
          resultText
        }
      });
      saveSessionState("virtual target round");
      return;
    }

    if (targetPicked.type === "safe") {
      targetResult.textContent = "SAFE";
      fateResult.textContent = "No fate spin.";
      setMainResult("SAFE - Nobody gets hit.", "safe");
      log(`Round ${roundNumber}: SAFE${roundState.card ? ` after event ${roundState.card.title || roundState.card.id}` : ""}`);
      recordSafeRoundForActivePlayers();
      lastSelectedTargets = [];
      lastTargetPicked = targetPicked;
      renderPlayers();
      updateStats();
      await consumeRoundModifiers(consumedRoundModifierIds(roundState));
      await postRoundResult({ roundNumber, eventId: roundState.card?.id || null, eventTitle: roundState.card?.title || null, resultType: "safe", targets: [] });
      saveSessionState("safe round");
      return;
    }

    let targets = targetPicked.type === "all"
      ? activeShockers()
      : (targetPicked.type === "multi" ? (targetPicked.shockers || []).filter(Boolean) : [targetPicked.shocker].filter(Boolean));
    if (roundState.extraRandomTargets && targetPicked.type === "player") {
      let candidates = activeShockers().filter(s => !targets.some(t => t.id === s.id));
      for (let i = 0; i < Number(roundState.extraRandomTargets || 0) && candidates.length; i++) {
        const pickedExtra = candidates[Math.floor(Math.random() * candidates.length)];
        targets.push(pickedExtra);
        candidates = candidates.filter(s => s.id !== pickedExtra.id);
      }
    }

    if (roundState.extraTargets?.length) {
      for (const extra of roundState.extraTargets) {
        if (extra?.id && !targets.some(t => t.id === extra.id)) targets.push(extra);
      }
    }

    ({ targetPicked, targets } = applyPendingModifiersAfterTarget(roundState, targetPicked, targets));
    ({ targetPicked, targets } = await resolvePostTargetEffects(roundState, targetPicked, targets));

    const protection = removeProtectedTargets(roundState, targets);
    targets = protection.targets;
    if (!targets.length) return await endProtectedRound(roundState, protection.label);
    applyPlayerValueModifiers(roundState, targets);

    targetResult.textContent = formatTargetResultText(targetPicked, targets);
    setMainResult(targetResult.textContent, targetPicked.type === "all" ? "all" : "hit");

    const pause = randInt(document.getElementById("pauseMinMs").value, document.getElementById("pauseMaxMs").value);
    fateResult.textContent = "Preparing fate...";
    log(`Round ${roundNumber}: ${targetResult.textContent}. Fate starts in ${pause} ms.`);
    await sleep(pause);
    assertRoundOutputActive(cancellationVersion);

    const fateSegments = getFateConfigForRound(roundState).filter(f => f.weight > 0);
    drawCanvasWheel(fateWheel, fateSegments, "fate");
    const fatePicked = pickFateForRound(roundState);
    spinWheelToSegment(fateWheel, fateSegments, fatePicked, "fate");

    fateResult.textContent = "Spinning fate...";
    setMainResult("Calculating fate...");
    await sleep(config?.ui?.wheelSpinMs ?? 4200);
    assertRoundOutputActive(cancellationVersion);

    const fateValue = roundState.forceValue !== null && roundState.forceValue !== undefined
      ? roundState.forceValue
      : pickStrengthFromFate(fatePicked);
    // The value of the round without effects on one player. Event cards use it for other players.
    const value = finalValueForPlayer(roundState, fateValue, null);
    roundState.valueByPlayerId = Object.fromEntries(targets.map(target => [target.id, finalValueForPlayer(roundState, fateValue, target.id)]));
    const appliedText = describeAppliedValues(targets, value, roundState.valueByPlayerId);
    fateResult.textContent = `${fatePicked.name}: ${appliedText}`;
    const mainText = `${formatTargetResultText(targetPicked, targets)} - ${appliedText}`;
    setMainResult(mainText, value === 0 ? "" : (targetPicked.type === "all" ? "all" : "hit"));

    const hitDelay = randInt(document.getElementById("hitDelayMinMs").value, document.getElementById("hitDelayMaxMs").value);
    log(`Round ${roundNumber}: ${mainText}. Activation in ${hitDelay} ms.`);
    await sleep(hitDelay);
    assertRoundOutputActive(cancellationVersion);

    // Someone may have been eliminated while the wheels were spinning.
    targets = withoutEliminatedTargets(targets);
    if (!targets.length) return await endRoundWithoutHit(roundState);

    const wasAll = targetPicked.type === "all";
    let appliedById;
    let hitPlayers;
    if (roundState.suppressNormalActivation) {
      log(`Round ${roundNumber}: Normal physical output suppressed by event ${roundState.card?.title || roundState.card?.id || "card"}.`);
      const eventOutput = await runDeviceAwareEventEffects(roundState, targets, value, outputRunToken);
      assertRoundOutputActive(cancellationVersion);
      if (!eventOutput) throw new Error("The event output was cancelled or refused. The round does not count.");
      // The card decides who receives output. That can be other players than the selected targets.
      ({ appliedById, hitPlayers } = eventHits(roundState, eventOutput.delivery));
      if (!hitPlayers.length && !eventOutput.delivery.failures.length && eventOutput.blockedPlayerIds?.length) return await endProtectedRound(roundState, "PROTECTED");
      if (!hitPlayers.length) {
        roundState.outputFailed = eventOutput.delivery.failures.length > 0 || !eventOutput.delivery.skipped;
        return await endRoundWithoutHit(roundState);
      }
      recordRoundTargets(targets, { wasAll, countHit: false });
      recordRoundTargets(hitPlayers, { valueByTargetId: appliedById, countSelected: false });
    } else {
      appliedById = await activateTargets(targets, value, roundState, outputRunToken, cancellationVersion);
      assertRoundOutputActive(cancellationVersion);
      targets = targets.filter(target => Object.hasOwn(appliedById, target.id));
      hitPlayers = targets;
      if (!targets.length) {
        roundState.outputFailed = roundState.failedTargetIds.size > 0;
        return await endRoundWithoutHit(roundState);
      }
      // The hits above already happened, so they count even if Stop All cancels these extra effects.
      await runDeviceAwareEventEffects(roundState, targets, value, outputRunToken);
      recordRoundTargets(targets, { value, valueByTargetId: appliedById, wasAll });
    }

    const shockedPlayers = hitPlayers.filter(player => appliedById[player.id] > 0);
    if (shockedPlayers.length) lastShockedTargets = shockedPlayers;
    lastSelectedTargets = [...targets];
    lastTargetPicked = targetPicked;
    log(`Round ${roundNumber}: Activated ${hitPlayers.length} player(s): ${hitPlayers.map(player => `${player.name} ${describeValue(appliedById[player.id])}`).join(", ")}.`);
    await postRoundResult({
      roundNumber,
      eventId: roundState.card?.id || null,
      eventTitle: roundState.card?.title || null,
      resultType: shockedPlayers.length ? "shock" : "vibe",
      targets: hitPlayers.map(s => ({ playerId: s.id, name: s.name, rolledValue: appliedById[s.id] > 0 ? roundState.valueByPlayerId[s.id] ?? value : 0, appliedValue: appliedById[s.id], devices: (s.devices || []).map(d => ({ provider: d.provider || "openshock", deviceId: d.id, multiplierPercent: d.intensityMultiplier ?? 100 })) }))
    });
    renderPlayers();
    updateStats();
    await consumeRoundModifiers(consumedRoundModifierIds(roundState));
    saveSessionState("round completed");
  } catch (err) {
    setMainResult("Error");
    log(err.message);
    hideEventOverlay();
  } finally {
    await endOutputRun(outputRunToken);
    roundInProgress = false;
    updateSpinButton();
  }
}

function eliminateOne() {
  const active = activeShockers();
  if (!active.length) {
    log("No active players to eliminate.");
    return;
  }
  const picked = active[Math.floor(Math.random() * active.length)];
  setPlayerEliminated(picked, true, "random elimination");
  log(`Eliminated 1: ${picked.name}`);
}

async function resetGame(writeLog=true, { save = true, resetServer = false } = {}) {
  let freshServerState = null;

  if (resetServer) {
    const ok = window.confirm("Reset the current game state? The current SQLite session will be archived as JSON with a timestamp.");
    if (!ok) return;

    sessionSaveEnabled = false;
    freshServerState = await resetServerSessionState();
    sessionSaveEnabled = true;

    if (!freshServerState) return;
  }

  roundNumber = 0;
  fateDeck = [];
  activeRoundEvent = null;
  lastShockedTargets = [];
  lastSelectedTargets = [];
  lastTargetPicked = null;
  eliminated.clear();
  playerStats = {};
  ensureAllPlayerStats();

  if (freshServerState) {
    applySessionSnapshot(freshServerState);
  } else {
    targetResult.textContent = configuredPlayers?.length ? `${configuredPlayers.length} players loaded` : "No players configured";
    fateResult.textContent = "Waiting...";
    setMainResult("Ready");
    renderPlayers();
    redrawAllWheels();
  }

  if (writeLog) log("Game reset. Escalation round counter back to 0.");
  loadPlayerObjectivePanel();
  if (!resetServer && save) saveSessionState("game reset");
}

[
  "playerWeight","safeWeight","shockAllWeight","doubleHitChance",
  "pauseMinMs","pauseMaxMs","hitDelayMinMs","hitDelayMaxMs",
  "doubleDelayMinMs","doubleDelayMaxMs","duration","noRepeatMode",
  "intifaceGameEnabled","toyDurationMultiplier","toyVibeDurationMultiplier",
  "escalationEnabled","escalationPerRound","escalationMax","escalationDownPerRound","escalationMinWeight",
  "eventCardsEnabled","eventCardChance","eventCardDisplayMs",
  "playerPagesEnabled","playerAutoRefreshMs",
  "hostPageEnabled",
  "audiencePageEnabled",
  "objectiveRewardPoints","bodyguardRewardPoints","blessingCost","curseCost","shieldCost","mercyCost",
  "audienceTokenGrantAmount","audienceVoteThreshold","audienceCooldownSeconds","audienceMaxVotesPerRound",
  "shieldTokenCost","mercyTokenCost","blessingTokenCost","curseTokenCost","chaosTokenCost","guaranteeTokenCost"
].forEach(id => {
  document.getElementById(id).addEventListener("change", async () => {
    syncPageQrControls(id);
    redrawAllWheels();
    updateConfigPreview();
    if (["playerPagesEnabled", "hostPageEnabled", "audiencePageEnabled"].includes(id)) {
      await saveConfig();
      log(`${id} saved and applied live.`);
    }
  });
});

document.getElementById("saveConfigBtn").onclick = saveConfig;
document.getElementById("reloadConfigBtn").onclick = async () => { await loadConfig(); renderPlayers(); saveSessionState("config reload"); };
document.getElementById("resetGameBtn").onclick = () => resetGame(true, { resetServer: true });
document.getElementById("spinBtn").onclick = spinRound;
document.getElementById("stopBtn").onclick = stopAll;
document.getElementById("reloadBtn").onclick = () => loadShockers({ preserveSession: true, forceRefresh: true });
document.getElementById("setupBtn").onclick = () => { window.location.href = "/setup"; };
document.getElementById("elimOneBtn").onclick = eliminateOne;

document.addEventListener("keydown", (event) => {
  if (event.repeat) return;

  const activeElement = document.activeElement;
  const isTyping =
    activeElement &&
    ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(activeElement.tagName);

  if (isTyping) return;

  const keyboard = config?.keyboard || {};
  if (keyboard.spinEnabled === false) return;

  const spinKey = keyboard.spinKey || "F13";

  if (event.code === spinKey) {
    event.preventDefault();

    if (canStartRound()) spinRound();
  }
});

(async function init() {
  updateEventCardPanel(null);
  await loadEventCards();
  await loadConfig();
  await loadShockers({ preserveSession: true });
  await loadSessionState();
  if (shouldRedirectToPlayerSetup()) {
    window.location.replace("/setup");
    return;
  }
  await loadPlayerObjectivePanel();
  startOutputStatusPolling();
  startHostCommandPolling();
})();
