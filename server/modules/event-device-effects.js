var activeEventEffectRuns = new Map();
var nextEventEffectRunId = 1;

function cancelAllEventEffectRuns(reason = "cancelled") {
  for (const run of activeEventEffectRuns.values()) {
    run.cancelled = true;
    run.cancelReason = reason;
    run.wake?.();
  }
  activeEventEffectRuns.clear();
}

function normalizeEventProvider(value) {
  const raw = String(value || "any").toLowerCase();
  if (["toy", "intiface"].includes(raw)) return "toy";
  if (["shock", "openshock"].includes(raw)) return "shock";
  return "any";
}

function eventPlayerHasProvider(player, provider) {
  const devices = (player.devices || []).filter(device => device.enabled !== false && (typeof presenceDeviceAllowed !== 'function' || presenceDeviceAllowed(device)));
  if (provider === "toy") return devices.some(device => device.provider === "intiface" && device.online !== false);
  if (provider === "shock") return devices.some(device => device.provider === "openshock");
  return devices.some(device => device.provider === "openshock" || (device.provider === "intiface" && device.online !== false));
}

async function eligibleEventPlayers(provider = "any", excludedIds = []) {
  const normalized = normalizeEventProvider(provider);
  const state = readSessionState();
  const eliminated = new Set((state.eliminatedIds || []).map(String));
  const excluded = new Set((excludedIds || []).map(String));
  const players = await getConfiguredPlayers(null, { includeDisabled: true });
  return players.filter(player => player.enabled !== false && !eliminated.has(String(player.id)) && !excluded.has(String(player.id)) && eventPlayerHasProvider(player, normalized));
}

function scaleEventDevice(device, powerMultiplier = 1) {
  const multiplier = Math.max(0, Math.min(1, Number(powerMultiplier ?? 1) || 0));
  return { ...device, intensityMultiplier: clampPercent((Number(device.intensityMultiplier ?? 100) || 0) * multiplier) };
}

async function activateEventPlayer(player, { provider = "any", rolledValue = 0, mode = null, shockDurationMs = null, powerMultiplier = 1, durationMultiplier = 1, templateOverride = null, outputRunToken = null } = {}) {
  assertOutputRunActive(outputRunToken);
  // Sequences run for a while, so a player can be eliminated after the list was made.
  if (typeof isPlayerEliminated === 'function' && isPlayerEliminated(player.id)) {
    return { playerId: player.id, playerName: player.name, provider: normalizeEventProvider(provider), openshock: { ok: false, skipped: true, devices: [] }, intiface: [], ok: false, skipped: true, eliminated: true, reason: 'Player is eliminated' };
  }
  if (typeof syncDevicePresence === 'function') syncDevicePresence();
  const normalizedProvider = normalizeEventProvider(provider);
  const s = safety();
  const selectedValue = clampInt(rolledValue, 0, s.serverMaxShockIntensity ?? 99);
  const outcomeMode = String(mode || "").toLowerCase() === "vibe" || selectedValue === 0 ? "vibe" : "normal";
  const baseDuration = clampInt(shockDurationMs ?? s.defaultDurationMs ?? 700, s.minDurationMs ?? 300, s.maxDurationMs ?? 1000);
  const deviceList = (player.devices || []).filter(device => device.enabled !== false);
  const shockDevices = normalizedProvider === "toy" ? [] : deviceList.filter(device => device.provider === "openshock").map(device => scaleEventDevice(device, powerMultiplier));
  const toyDevices = normalizedProvider === "shock" ? [] : deviceList.filter(device => device.provider === "intiface").map(device => scaleEventDevice(device, powerMultiplier));

  const openshock = await activateOpenShockDevices(player, shockDevices, { rolledValue: selectedValue, mode: outcomeMode, shockDurationMs: Math.round(baseDuration * Math.max(0.1, Number(durationMultiplier) || 1)), exclusive: true, outputRunToken });
  assertOutputRunActive(outputRunToken);
  const cfg = gameIntifaceConfig();
  const toysAllowed = typeof isPlayerEliminated !== 'function' || !isPlayerEliminated(player.id);
  const activeToys = toysAllowed ? toyDevices : [];
  const intiface = activeToys.map(device => {
    const normalDuration = gameToyDurationMs(baseDuration, outcomeMode, device);
    const durationMs = clampInt(Math.round(normalDuration * Math.max(0.1, Number(durationMultiplier) || 1)), cfg.minDurationMs, Math.max(cfg.minDurationMs, cfg.maxDurationMs));
    return {
      ...startGameToyRun(device, {
        rolledValue: selectedValue,
        mode: outcomeMode,
        shockDurationMs: baseDuration,
        requireGameIntegration: true,
        durationMsOverride: durationMs,
        templateOverride,
        outputRunToken
      }),
      provider: "intiface",
      deviceName: device.name
    };
  });
  const delivery = typeof summarizeDelivery === "function" ? summarizeDelivery(shockDevices, openshock, activeToys, intiface) : null;
  if (delivery) recordDeliveryAttempts(delivery, { source: "event", mode: outcomeMode, requestedValue: selectedValue, durationMs: baseDuration });
  return {
    playerId: player.id,
    playerName: player.name,
    provider: normalizedProvider,
    mode: outcomeMode,
    delivery,
    openshock,
    intiface,
    ok: Boolean(openshock.ok || intiface.some(item => item.ok))
  };
}

function pickRandomPlayers(players, effect) {
  const source = players.slice();
  const percent = Number(effect.percentage ?? effect.percent ?? 0);
  let count = Number(effect.count ?? 0);
  if (percent > 0) count = Math.ceil(source.length * Math.max(0, Math.min(100, percent)) / 100);
  if (!Number.isFinite(count) || count <= 0) count = 1;
  count = Math.min(source.length, Math.max(1, Math.round(count)));
  const picked = [];
  while (source.length && picked.length < count) {
    const index = Math.floor(Math.random() * source.length);
    picked.push(source.splice(index, 1)[0]);
  }
  return picked;
}

// Stop All wakes a waiting sequence, so nobody has to wait for the rest of its pause.
function delayEventRun(run, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, Math.max(0, Number(ms) || 0));
    run.wake = () => { clearTimeout(timer); resolve(); };
  });
}

// Targets can have their own value, for example through a Curse or Mercy.
function eventRolledValue(context, player) {
  const values = context.rolledValueByPlayerId || {};
  return Object.hasOwn(values, player.id) ? values[player.id] : context.rolledValue;
}

async function executeEventSequence(run) {
  try {
    for (let i = 0; i < run.players.length; i += 1) {
      if (run.cancelled || activeEventEffectRuns.get(run.id) !== run) break;
      const result = await activateEventPlayer(run.players[i], { ...run.options, rolledValue: eventRolledValue(run.options, run.players[i]) });
      run.results.push(result);
      // A missing device must not cancel the remaining players' safe outputs.
      if (i < run.players.length - 1) await delayEventRun(run, run.delayMs);
    }
  } catch (err) {
    run.error = err.message;
  } finally {
    if (activeEventEffectRuns.get(run.id) === run) activeEventEffectRuns.delete(run.id);
  }
}

async function startEventSequence(effect, context) {
  const provider = normalizeEventProvider(effect.provider || context.provider || "any");
  const exclusions = [
    ...(Array.isArray(effect.excludePlayerIds) ? effect.excludePlayerIds : []),
    ...(effect.excludeTargets === true ? (context.targetPlayerIds || []) : [])
  ];
  const eligible = await eligibleEventPlayers(provider, exclusions);
  // Without repeats, a sequence that is long enough would have reached the protected players too.
  const reachesEveryone = effect.allowRepeat !== true && Number(effect.count || eligible.length) >= eligible.length;
  const candidates = withoutProtectedPlayers(eligible, context, reachesEveryone);
  if (!candidates.length) return { ok: true, skipped: true, reason: `No eligible ${provider} players` };
  const allowRepeat = effect.allowRepeat === true;
  let count = Math.max(1, Math.round(Number(effect.count || candidates.length)));
  const ordered = [];
  if (allowRepeat) {
    for (let i = 0; i < count; i += 1) ordered.push(candidates[Math.floor(Math.random() * candidates.length)]);
  } else {
    const shuffled = pickRandomPlayers(candidates, { count: Math.min(count, candidates.length) });
    ordered.push(...shuffled);
  }
  const shockDurationMs = Number(context.shockDurationMs || 700);
  const requestedDelay = Math.max(0, Number(effect.delayMs ?? 1200));
  const delayMs = provider === "shock" ? Math.max(requestedDelay, shockDurationMs + 500) : Math.max(250, requestedDelay);
  const id = `event-run-${nextEventEffectRunId++}`;
  const run = {
    id,
    cancelled: false,
    players: ordered,
    delayMs,
    results: [],
    options: {
      provider,
      rolledValue: context.rolledValue,
      rolledValueByPlayerId: context.rolledValueByPlayerId,
      mode: effect.mode || context.mode,
      shockDurationMs,
      powerMultiplier: Number(effect.powerMultiplier ?? context.powerMultiplier ?? 1),
      durationMultiplier: Number(effect.durationMultiplier ?? context.durationMultiplier ?? 1),
      templateOverride: effect.templateOverride || context.templateOverride || null,
      outputRunToken: context.outputRunToken
    }
  };
  activeEventEffectRuns.set(id, run);
  run.finished = executeEventSequence(run).catch(err => console.warn(`[Events] Sequence ${id} failed: ${err.message}`));
  context.sequences?.push(run);
  return { ok: true, started: true, runId: id, provider, playerCount: ordered.length, delayMs };
}

// A random effect simply picks someone else. Protection only counts as used when it blocked an effect
// that would have hit the player, or when nobody else was left to pick.
function withoutProtectedPlayers(players, context, wouldHit = true) {
  const protectedIds = new Set((context.protectedPlayerIds || []).map(String));
  const allowed = players.filter(player => !protectedIds.has(String(player.id)));
  if (wouldHit || !allowed.length) {
    for (const player of players) if (protectedIds.has(String(player.id))) context.blockedPlayerIds?.add(String(player.id));
  }
  return allowed;
}

async function executeEventActivationEffect(effect, context) {
  const type = String(effect.type || "");
  if (type === "sequencePlayers") return startEventSequence(effect, context);

  let provider = "any";
  let players = [];
  const targetIds = (context.targetPlayerIds || []).map(String);
  if (type === "activateTargetToys") provider = "toy";
  if (type === "activateTargetShocks") provider = "shock";
  if (type === "activateAllToys" || type === "activateOtherToys" || type === "activateRandomToyPlayers") provider = "toy";
  if (type === "activateRandomShockPlayers") provider = "shock";

  const excludedIds = (type === "activateOtherToys" || effect.excludeTargets === true) ? targetIds : [];
  const all = await eligibleEventPlayers(provider, excludedIds);
  if (["activateTargetDevices", "activateTargetToys", "activateTargetShocks"].includes(type)) players = withoutProtectedPlayers(all.filter(player => targetIds.includes(String(player.id))), context);
  else if (["activateRandomToyPlayers", "activateRandomShockPlayers"].includes(type)) players = pickRandomPlayers(withoutProtectedPlayers(all, context, false), effect);
  else players = withoutProtectedPlayers(all, context);

  if (!players.length) return { ok: true, skipped: true, reason: "No eligible players", type };
  const results = [];
  for (const player of players) {
    results.push(await activateEventPlayer(player, {
      provider,
      rolledValue: eventRolledValue(context, player),
      mode: effect.mode || context.mode,
      shockDurationMs: context.shockDurationMs,
      powerMultiplier: Number(effect.powerMultiplier ?? context.powerMultiplier ?? 1),
      durationMultiplier: Number(effect.durationMultiplier ?? context.durationMultiplier ?? 1),
      templateOverride: effect.templateOverride || context.templateOverride || null,
      outputRunToken: context.outputRunToken
    }));
  }
  return { ok: results.some(result => result.ok), type, provider, results };
}

function validateEventDeviceEffect(raw) {
  const effect = raw && typeof raw === "object" ? { ...raw } : {};
  const type = String(effect.type || "");
  const allowed = new Set([
    "activateTargetDevices", "activateTargetToys", "activateTargetShocks", "activateAllToys", "activateOtherToys",
    "activateRandomToyPlayers", "activateRandomShockPlayers", "sequencePlayers", "devicePowerModifier", "deviceDurationModifier", "toyTemplateOverride"
  ]);
  if (!allowed.has(type)) throw new Error(`Unsupported device-aware event effect '${type || "missing"}'`);

  if (effect.powerMultiplier !== undefined) {
    const power = Number(effect.powerMultiplier);
    if (!Number.isFinite(power) || power < 0 || power > 1) throw new Error(`${type}.powerMultiplier must be between 0 and 1`);
    effect.powerMultiplier = power;
  }
  if (effect.durationMultiplier !== undefined) {
    const duration = Number(effect.durationMultiplier);
    if (!Number.isFinite(duration) || duration < 0.1 || duration > 5) throw new Error(`${type}.durationMultiplier must be between 0.1 and 5`);
    effect.durationMultiplier = duration;
  }
  if (["activateRandomToyPlayers", "activateRandomShockPlayers"].includes(type) && effect.count !== undefined) {
    const count = Number(effect.count);
    if (!Number.isFinite(count) || count < 1 || count > 50) throw new Error(`${type}.count must be between 1 and 50`);
    effect.count = Math.round(count);
  }
  if (type === "sequencePlayers") {
    const provider = String(effect.provider || "any").toLowerCase();
    if (!["any", "toy", "shock"].includes(provider)) throw new Error("sequencePlayers.provider must be any, toy, or shock");
    effect.provider = provider;
    const count = Number(effect.count ?? 1);
    if (!Number.isFinite(count) || count < 1 || count > 50) throw new Error("sequencePlayers.count must be between 1 and 50");
    effect.count = Math.round(count);
    const delayMs = Number(effect.delayMs ?? 1200);
    if (!Number.isFinite(delayMs) || delayMs < 250 || delayMs > 60000) throw new Error("sequencePlayers.delayMs must be between 250 and 60000");
    effect.delayMs = Math.round(delayMs);
    effect.allowRepeat = effect.allowRepeat === true;
  }
  if (type === "devicePowerModifier") {
    const multiplier = Number(effect.multiplier ?? effect.value);
    if (!Number.isFinite(multiplier) || multiplier < 0 || multiplier > 1) throw new Error("devicePowerModifier.multiplier must be between 0 and 1");
    effect.multiplier = multiplier;
  }
  if (type === "deviceDurationModifier") {
    const multiplier = Number(effect.multiplier ?? effect.value);
    if (!Number.isFinite(multiplier) || multiplier < 0.1 || multiplier > 5) throw new Error("deviceDurationModifier.multiplier must be between 0.1 and 5");
    effect.multiplier = multiplier;
  }
  if (type === "toyTemplateOverride") {
    const templateId = String(effect.templateId || effect.template || effect.value || "").trim();
    const templates = readGameIntifaceTemplates();
    if (!templateId || !templates.some(template => String(template.id) === templateId)) throw new Error(`Unknown Toy template '${templateId || "missing"}'`);
    effect.templateId = templateId;
  }
  return effect;
}

async function runEventDeviceEffects({ effects = [], targetPlayerIds = [], protectedPlayerIds = [], rolledValue = 0, rolledValueByPlayerId = {}, mode = null, shockDurationMs = 700, outputRunToken = null } = {}, { waitForSequences = false } = {}) {
  assertOutputRunActive(outputRunToken);
  if (typeof capturePresenceRun === 'function' && outputRunToken == null) outputRunToken = beginOutputRun();
  const context = { targetPlayerIds, protectedPlayerIds, blockedPlayerIds: new Set(), rolledValue, rolledValueByPlayerId, mode, shockDurationMs, powerMultiplier: 1, durationMultiplier: 1, templateOverride: null, outputRunToken, sequences: [] };
  const results = [];
  for (const raw of Array.isArray(effects) ? effects : []) {
    assertOutputRunActive(outputRunToken);
    const effect = validateEventDeviceEffect(raw);
    const type = effect.type;
    if (type === "devicePowerModifier") { context.powerMultiplier *= effect.multiplier; continue; }
    if (type === "deviceDurationModifier") { context.durationMultiplier *= effect.multiplier; continue; }
    if (type === "toyTemplateOverride") { context.templateOverride = effect.templateId; continue; }
    results.push(await executeEventActivationEffect(effect, context));
  }
  // A started sequence says nothing about its output, so the game waits for the real results.
  if (waitForSequences && context.sequences.length) {
    await Promise.all(context.sequences.map(run => run.finished));
    assertOutputRunActive(outputRunToken);
    const cancelled = context.sequences.find(run => run.cancelled);
    if (cancelled) throw new Error(`Event sequence cancelled: ${cancelled.cancelReason || "stopped"}`);
  }
  const activations = [...results.flatMap(item => item.results || []), ...context.sequences.flatMap(run => run.results)];
  return { ok: true, results, delivery: summarizeEventDelivery(activations), blockedPlayerIds: Array.from(context.blockedPlayerIds) };
}

// Lists the players whose devices accepted the output. They are not always the selected targets.
function summarizeEventDelivery(activations) {
  const known = activations.filter(item => item.delivery);
  const players = new Map();
  for (const item of known) {
    const accepted = item.delivery.devices.filter(device => device.status === "delivered");
    if (!accepted.length) continue;
    const id = String(item.playerId);
    const shocked = item.mode !== "vibe";
    const previous = players.get(id);
    // A real hit outranks a vibe when a player received both.
    if (previous?.shocked && !shocked) continue;
    const appliedValue = shocked ? Math.max(...accepted.map(device => device.appliedValue)) : 0;
    players.set(id, { playerId: id, shocked, appliedValue: Math.max(appliedValue, previous?.appliedValue || 0) });
  }
  return {
    players: Array.from(players.values()),
    skipped: known.some(item => item.delivery.status === "skipped"),
    failures: known.filter(item => item.delivery.failures.length).map(item => ({ playerId: item.playerId, playerName: item.playerName, failures: item.delivery.failures }))
  };
}
