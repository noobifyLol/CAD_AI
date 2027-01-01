function switchTab(name) {
  const tabs   = ['generate','debug','analyze','guide'];
  const tabEls = document.querySelectorAll('.tab');
  tabEls.forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  tabEls[tabs.indexOf(name)].classList.add('active');
  document.getElementById(`tab-${name}`).classList.add('active');
}

function setStatus(id, msg, type) {
  const el = document.getElementById(id);
  el.textContent = msg;
  el.className = `status show ${type}`;
}

// Usage counts (visits, copies, parts added to Onshape) for the site's own stats page. Nothing
// about the prompt or the person is sent; signed-in users are counted as signed in.
function countUsage(kind) {
  try {
    fetch('/usage', { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ kind, page: 'site' }), keepalive: true }).catch(() => {});
  } catch { /* counting must never get in the way */ }
}

async function loadRuntimeConfig() {
  // The header says what the site does, not which AI model is behind it (the models change;
  // docs/COMPLETE_DOCUMENTATION.md has the history).
  try {
    const response = await fetch('/health');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Health check failed');
    runtimeConfig = data;
    updateEngineHint();
  } catch { /* the page works without it */ }
}

let runtimeConfig = null;

function updateEngineHint() {
  const hint = document.getElementById('gen-engine-hint');
  const engine = document.getElementById('gen-engine')?.value;
  if (!hint) return;
  const deepcad = runtimeConfig?.deepcad;
  if (engine === 'auto') {
    // The library size comes from the server (it depends on the installed dataset).
    const parts = deepcad?.library?.parts;
    const dataset = parts ? `a ${Number(parts).toLocaleString('en-US')}-part CAD dataset` : 'the CAD dataset';
    hint.textContent = `The AI plans the object, writes the part, and every attempt is test-built before you see it. If it cannot make a part that builds, the closest real part from ${dataset} is used.`;
  } else if (engine === 'deepcad' && deepcad && !deepcad.configured) {
    hint.textContent = 'The DeepCAD model is not connected yet: set DEEPCAD_MODEL_URL on the server (see hf_space/README.md). JSON import below still works.';
  } else if (engine === 'deepcad') {
    hint.textContent = 'Text2CAD predicts exact sketch + extrude steps; the server compiles them to FeatureScript. The first request after the Space sleeps can take a minute.';
  } else {
    hint.textContent = '';
  }
}

const outputGenerationIds = {};
let debugSourceGenerationId = null;
let runModalContext = null;

function formatTimestamp(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return new Date().toLocaleString();
  return date.toLocaleString();
}

// Visitors see a short, plain note; database details stay in the server log.
function databaseStatusText(database) {
  if (database?.ok) return 'saved to your history';
  return 'ready to paste into Onshape';
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function formatOrchestration(orchestration) {
  if (!orchestration) return '';
  const passes = orchestration.passes || {};
  const lines = [
    `Status: ${orchestration.status || 'unknown'}`,
    `Completion level: ${orchestration.completionLevel || 'unknown'}`,
    `Failed pass: ${orchestration.failedPass || 'none'}`,
  ];

  if (passes.decomposition?.steps?.length) {
    lines.push(`Decomposition steps: ${passes.decomposition.steps.length}`);
  }
  if (passes.operationPlan?.family) {
    lines.push(`Operation family: ${passes.operationPlan.family}`);
  }
  if (passes.blocks?.selectedCandidateId) {
    lines.push(`Selected block candidate: ${passes.blocks.selectedCandidateId}`);
  }
  if (passes.weave?.status) {
    lines.push(`Weave status: ${passes.weave.status}`);
  }
  if (passes.generation?.selectedCandidateId) {
    lines.push(`Selected candidate: ${passes.generation.selectedCandidateId}`);
  }
  if (passes.fallback?.used && passes.fallback.used !== 'none') {
    lines.push(`Fallback used: ${passes.fallback.used}`);
  }
  if (orchestration.validation) {
    lines.push(`Validator issues: ${orchestration.validation.localIssueCount || 0}`);
    lines.push(`Fatal checks: ${orchestration.validation.fatalIssueCount || 0}`);
  }
  if (Array.isArray(orchestration.omissions) && orchestration.omissions.length) {
    lines.push(`Omissions: ${orchestration.omissions.join(' | ')}`);
  }
  if (Array.isArray(orchestration.warnings) && orchestration.warnings.length) {
    lines.push(`Warnings: ${orchestration.warnings.join(' | ')}`);
  }
  return lines.join('\n');
}

// The run details panel is for debugging: shown for failures, or always with ?debug=1.
const DEBUG_PANELS = new URLSearchParams(location.search).has('debug');

function showRunModal({ title, ok, message, createdAt, database, generationId, prompt, learning, orchestration, outputKind, errorMessages }) {
  if (ok && !DEBUG_PANELS) return;
  const backdrop = document.getElementById('run-modal-backdrop');
  const summary = document.getElementById('run-modal-summary');
  const feedbackPanel = document.getElementById('run-feedback-panel');
  const learningResult = document.getElementById('run-learning-result');
  const notes = document.getElementById('run-feedback-notes');
  const passBox = document.getElementById('run-modal-passes');
  if (!backdrop || !summary || !feedbackPanel || !learningResult || !notes || !passBox) return;

  runModalContext = {
    generationId: generationId || null,
    prompt: prompt || '',
    outputKind: outputKind || 'generation',
    errorMessages: errorMessages || '',
  };

  setText('run-modal-title', title);
  setText('run-modal-time', `Timestamp: ${formatTimestamp(createdAt)}`);
  setText('run-modal-db', databaseStatusText(database));
  setText('run-modal-id', generationId || 'None');
  setText('run-modal-memory', String(learning?.memories ?? 0));
  setText('run-modal-docs', String(learning?.docs ?? 0));
  setText('run-modal-examples', String(learning?.examples ?? 0));
  setText('run-modal-pipeline-status', orchestration?.status || 'unknown');
  setText('run-modal-failed-pass', orchestration?.failedPass || 'None');
  setText('run-modal-datasets', String(orchestration?.provenance?.datasetRows?.length ?? 0));
  setText('run-modal-sources', String(orchestration?.provenance?.sourceRows?.length ?? 0));

  summary.textContent = message;
  summary.className = `modal-summary ${ok ? 'ok' : 'error'}`;
  notes.value = '';
  learningResult.textContent = '';
  learningResult.classList.remove('show');
  const orchestrationText = formatOrchestration(orchestration);
  passBox.textContent = orchestrationText;
  passBox.style.display = orchestrationText ? 'block' : 'none';
  feedbackPanel.classList.toggle('show', Boolean(generationId || prompt));
  backdrop.classList.add('show');
}

function closeRunModal() {
  const backdrop = document.getElementById('run-modal-backdrop');
  if (backdrop) backdrop.classList.remove('show');
}

async function submitRunFeedback(signal, rating) {
  if (!runModalContext) return;

  const resultEl = document.getElementById('run-learning-result');
  const notesEl = document.getElementById('run-feedback-notes');
  const feedback = notesEl?.value.trim() || '';
  if (!resultEl) return;

  resultEl.textContent = 'Analyzing this outcome against the learning database...';
  resultEl.classList.add('show');

  try {
    const r = await fetch('/learning/analyze', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        generationId: runModalContext.generationId,
        prompt: runModalContext.prompt,
        signal,
        rating,
        feedback,
        errorMessages: runModalContext.errorMessages,
      })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Learning analysis failed');

    const knowledgeStatus = data.memory?.details?.cadKnowledge;
    const memoryText = data.memory?.ok
      ? 'Saved a new weighted memory row.'
      : data.memory?.error
        ? `Memory not saved: ${data.memory.error}`
        : 'Memory save skipped.';
    const knowledgeText = knowledgeStatus?.ok
      ? 'Saved or updated a cad_knowledge lesson row.'
      : knowledgeStatus?.error
        ? `cad_knowledge not saved: ${knowledgeStatus.error}`
        : '';
    const pruneText = data.feedback?.prune?.details
      ? `Pruned memories this round: ${data.feedback.prune.details.prunedCount ?? 0}.`
      : '';

    resultEl.textContent = [
      data.analysis?.summary,
      data.analysis?.whatWentWrong ? `What was wrong: ${data.analysis.whatWentWrong}` : '',
      data.analysis?.weightAdvice ? `Weights: ${data.analysis.weightAdvice}` : '',
      memoryText,
      knowledgeText,
      pruneText,
    ].filter(Boolean).join('\n');
  } catch (e) {
    resultEl.textContent = `Learning analysis failed: ${e.message}`;
  }
}

async function checkLearningDiagnostics() {
  const box = document.getElementById('learning-diagnostics');
  if (!box) return;
  box.textContent = 'Checking database...';
  box.classList.add('show');

  try {
    const r = await fetch('/learning/diagnostics');
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Diagnostics failed');

    const tableLines = (data.tables || []).map(table => {
      const status = table.available ? `${table.count} rows` : `missing/unavailable: ${table.error}`;
      return `${table.table}: ${status}`;
    });
    const recent = (data.recentGenerations || []).map(row => {
      return `- ${row.created_at} | ${row.shape_type || 'UNKNOWN'} | ${String(row.prompt || '').slice(0, 90)}`;
    });
    const memory = (data.topMemory || []).map(row => {
      return `- q=${row.quality_score} uses=${row.usage_count} ok=${row.success_count} fail=${row.failure_count} | ${row.title}`;
    });

    box.textContent = [
      `Connection: ${data.supabaseEnabled ? 'Connected' : 'Disabled'}`,
      `Adaptive schema: ${data.schemaReady ? 'Ready' : `Missing ${data.missingAdaptiveTables?.join(', ') || 'required tables'}`}`,
      `FeatureScript docs: ${data.featureScriptDocs?.enabled ? `${data.featureScriptDocs.chunks} indexed chunks` : 'Not found'}`,
      `Neural reranker: ${data.adaptiveNetwork ? `${data.adaptiveNetwork.hiddenLayers?.join('x') || 'configured'} hidden layers, ${data.adaptiveNetwork.trainedSteps || 0} training steps, source=${data.adaptiveNetwork.source}` : 'Not available'}`,
      '',
      'Tables:',
      ...tableLines,
      '',
      'Recent generations:',
      ...(recent.length ? recent : ['No generation rows visible.']),
      '',
      'Top memory:',
      ...(memory.length ? memory : ['No memory rows visible. Run the migration, then npm run seed:knowledge.']),
    ].join('\n');
  } catch (e) {
    box.textContent = `Diagnostics failed: ${e.message}`;
  }
}

function setOutput(id, code, copyBtnId, generationId = null) {
  const el = document.getElementById(id);
  el.textContent = code || 'No compile-safe FeatureScript returned for this run.';
  if (code) el.classList.remove('empty');
  else el.classList.add('empty');
  if (generationId) outputGenerationIds[id] = generationId;
  else delete outputGenerationIds[id];
  if (copyBtnId) document.getElementById(copyBtnId).disabled = !code;
  if (id === 'gen-output') {
    const verifyBtn = document.getElementById('verify-btn');
    if (verifyBtn) verifyBtn.disabled = !code;
    const sendBtn = document.getElementById('send-onshape-btn');
    if (sendBtn) sendBtn.disabled = !code;
    renderVerification(null);
  }
}

function setThinking(prefix, text) {
  const wrap = document.getElementById(`${prefix}-thinking-wrap`);
  const body = document.getElementById(`${prefix}-thinking-body`);
  const header = document.getElementById(`${prefix}-thinking-header`);
  if (!wrap || !body || !header) return;

  if (!text) {
    wrap.style.display = 'none';
    body.textContent = '';
    body.classList.remove('open');
    header.classList.remove('open');
    return;
  }

  wrap.style.display = 'block';
  body.textContent = text;
  body.classList.remove('open');
  header.classList.remove('open');
}

function toggleThinking(prefix) {
  const body = document.getElementById(`${prefix}-thinking-body`);
  const header = document.getElementById(`${prefix}-thinking-header`);
  if (!body || !header) return;

  body.classList.toggle('open');
  header.classList.toggle('open');
}

function showCopyToast() {
  const toast = document.getElementById('copy-toast');
  if (!toast) return;
  toast.classList.add('show');
  clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => toast.classList.remove('show'), 2000);
}

async function copyCode(outputId) {
  const text = document.getElementById(outputId).textContent;
  await navigator.clipboard.writeText(text);
  showCopyToast();
  countUsage('copy');

  const generationId = outputGenerationIds[outputId];
  if (generationId) {
    fetch('/feedback', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ generationId, signal: 'copied' })
    }).catch(() => {});
  }
}

function sendToDebug() {
  const code = document.getElementById('gen-output').textContent;
  if (code && !document.getElementById('gen-output').classList.contains('empty')) {
    document.getElementById('debug-code').value = code;
    debugSourceGenerationId = outputGenerationIds['gen-output'] || null;
    switchTab('debug');
  }
}

// ── Verification (static validator + live Onshape execution) ──
const VERDICT_TEXT = {
  works_in_onshape: ['works', 'Works in Onshape', 'The feature ran in a real Onshape Part Studio with no errors.'],
  fails_in_onshape: ['fails', 'Fails in Onshape', 'Onshape reported errors when running this feature.'],
  fails_test_build: ['fails', 'Fails the test build', 'A test build with the same rules as Onshape failed, so Onshape would fail too.'],
  builds_locally: ['works', 'Builds in the test build', 'Built with its default values using the same rules as Onshape. The live Onshape check was not run.'],
  works_in_simulator: ['works', 'Builds in the FeatureScript simulator', "Ran Onshape's own standard library on an OpenCascade kernel and produced the part below."],
  fails_in_simulator: ['fails', 'Fails in the FeatureScript simulator', "Running it with Onshape's standard library hit the errors below; Onshape would report the same."],
  static_ok: ['unchecked', 'Passes the static validator', 'Not executed'],
  static_errors: ['fails', 'Static validator found problems', 'Fix these before pasting into Onshape.'],
};

function renderVerification(result) {
  const box = document.getElementById('gen-verify');
  if (!box) return;
  box.replaceChildren();
  if (!result) {
    box.className = 'verify-box';
    return;
  }
  const [tone, title, detail] = VERDICT_TEXT[result.verdict] || ['unchecked', 'Verification', ''];
  box.className = `verify-box show ${tone}`;
  const titleEl = document.createElement('div');
  titleEl.className = 'verify-title';
  titleEl.textContent = title;
  const detailEl = document.createElement('div');
  const skipped = result.simulation?.available === false ? result.simulation.reason : result.onshape?.skippedReason;
  detailEl.textContent = result.verdict === 'static_ok' && skipped ? `${detail}: ${skipped}` : detail;
  box.append(titleEl, detailEl);
  // A simulation that stopped part-way has only the pieces built so far: show nothing of it
  // (a gauntlet was pictured as its first box). Several pieces get an orange heads-up.
  const sim = result.simulation?.gaps?.length ? { ...result.simulation, parts: [], image: null } : result.simulation;
  const pieces = sim?.parts?.length || result.local?.metrics?.bodies || 0;
  if (pieces > 1 && tone === 'works') {
    box.className = 'verify-box show unchecked';
    titleEl.textContent = `Builds, but as ${pieces} separate pieces`;
    detailEl.textContent = 'If this should be one solid part, ask for a change such as "join all the pieces into one part".';
  }
  if (sim?.available && sim.parts?.length) {
    const parts = document.createElement('div');
    parts.className = 'verify-parts';
    parts.textContent = sim.parts.map((p, i) => `Part ${i + 1}: ${p.size_in.map(v => +v.toFixed(3)).join(' × ')} in, ${+p.volume_in3.toFixed(4)} in³`).join(' · ');
    box.append(parts);
  }
  if (sim?.image) {
    const img = document.createElement('img');
    img.className = 'verify-preview';
    img.alt = 'Simulated part preview';
    img.src = sim.image;
    box.append(img);
  }
  const problems = [
    ...(result.onshape?.errors || []).map(e => `Onshape: ${e.message}`),
    ...(result.local?.ok === false && result.local.error ? [`${result.local.line ? `Line ${result.local.line}: ` : ''}${result.local.error}`] : []),
    ...(sim?.errors || []).map(e => `Simulator: ${e}`),
    ...(sim?.warnings || []).map(w => `Note: ${w}`),
    ...(sim?.gaps || []).map(g => `Not simulated: ${g}`),
    ...(result.static?.ok ? [] : (result.static?.issues || []).map(i => `${i.line ? `Line ${i.line}: ` : ''}${i.message}`)),
  ].slice(0, 8);
  if (problems.length) {
    const list = document.createElement('ul');
    for (const problem of problems) {
      const item = document.createElement('li');
      item.textContent = problem;
      list.append(item);
    }
    box.append(list);
  }
}

async function verifyGeneratedCode() {
  const output = document.getElementById('gen-output');
  if (output.classList.contains('empty')) return;
  const btn = document.getElementById('verify-btn');
  btn.disabled = true;
  btn.textContent = 'Verifying…';
  try {
    const r = await fetch('/verify', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ code: output.textContent }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Verification failed');
    renderVerification(data);
  } catch (e) {
    renderVerification({ verdict: 'static_errors', static: { ok: false, issues: [{ message: e.message }] }, onshape: {} });
  } finally {
    btn.textContent = 'Verify in Onshape';
    btn.disabled = false;
  }
}

// ── DeepCAD (Text2CAD) generation and JSON import ──
// Returns { done: true } when it produced code, or { done: false, reason } when Auto
// mode should hand the prompt to the parametric generator instead.
async function runDeepcad(body, { button, busyLabel, idleLabel, prompt }) {
  button.innerHTML = `<div class="spinner"></div><span>${busyLabel}</span>`;
  button.disabled = true;
  setStatus('gen-status', body.sequence ? 'Compiling the CAD sequence…' : 'Asking the Text2CAD model (a sleeping Space can take a minute to wake)…', 'loading');
  setThinking('gen', '');
  try {
    const r = await fetch('/generate-deepcad', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(body),
    });
    const data = await r.json();
    if (body.auto && data.route === 'parametric') return { done: false, reason: data.reason };
    if (!r.ok) {
      if (body.auto && r.status === 422) return { done: false, reason: 'the DeepCAD model could not build this part' };
      if (body.auto) return { done: false, unavailable: true, reason: `the DeepCAD model is unavailable (${data.error || `HTTP ${r.status}`})` };
      throw new Error(data.error || 'DeepCAD generation failed');
    }
    setOutput('gen-output', data.code, 'copy-btn');
    renderVerification(data.verification);
    const steps = `${data.stats.steps} sketch/extrude step${data.stats.steps === 1 ? '' : 's'}`;
    const notes = data.warnings?.length ? ` ${data.warnings.join(' ')}` : '';
    const source = data.generationMode === 'deepcad_library'
      ? `from a real DeepCAD part ("${String(data.model?.match || '').slice(0, 90)}")`
      : `with the DeepCAD model from ${steps}`;
    const otherNotes = data.generationMode === 'deepcad_library' ? (data.warnings || []).filter(w => !w.startsWith('Closest real DeepCAD part')).join(' ') : notes.trim();
    setStatus('gen-status', `Generated "${data.featureLabel}" ${source}.${otherNotes ? ` ${otherNotes}` : ''}`, 'ok');
    setThinking('gen', JSON.stringify(data.sequence, null, 2));
    if (data.code && prompt) rememberPart(prompt, data);
    return { done: true };
  } catch (e) {
    if (body.auto) return { done: false, unavailable: true, reason: `the DeepCAD model could not be reached (${e.message})` };
    setStatus('gen-status', `Error: ${e.message}`, 'error');
    showRunModal({
      title: 'DeepCAD generation failed',
      ok: false,
      message: e.message,
      createdAt: new Date().toISOString(),
      prompt,
      orchestration: null,
      outputKind: 'generation',
    });
    return { done: true };
  } finally {
    button.textContent = idleLabel;
    button.disabled = false;
  }
}

async function compileDeepcadJson() {
  const raw = document.getElementById('deepcad-json').value.trim();
  if (!raw) return;
  let sequence;
  try {
    sequence = JSON.parse(raw);
  } catch (e) {
    setStatus('gen-status', `That is not valid JSON: ${e.message}`, 'error');
    return;
  }
  await runDeepcad({ sequence }, {
    button: document.getElementById('deepcad-json-btn'),
    busyLabel: 'Compiling',
    idleLabel: 'Compile JSON to FeatureScript',
    prompt: 'Imported CAD sequence',
  });
}

// The part being worked on: each successful generation or edit, so follow-up messages
// ("make it taller") edit it instead of starting over. "New part" clears it.
let partSession = [];

function rememberPart(prompt, data) {
  // A brand-new part (not an edit) starts a new session.
  if (!String(data.generationMode || '').startsWith('edit')) partSession = [];
  partSession = [...partSession, { prompt, code: data.code, featureName: data.featureName, featureLabel: data.featureLabel }].slice(-6);
  const banner = document.getElementById('edit-banner');
  if (banner) {
    document.getElementById('edit-part-name').textContent = data.featureLabel || 'your part';
    banner.hidden = false;
  }
  const input = document.getElementById('gen-prompt');
  if (input) {
    input.value = '';
    input.placeholder = 'Describe a change to this part, or press "New part" to start over.';
  }
}

function startNewPart() {
  partSession = [];
  const banner = document.getElementById('edit-banner');
  if (banner) banner.hidden = true;
  const input = document.getElementById('gen-prompt');
  if (input) {
    input.placeholder = 'Describe the part: shape, dimensions, holes, fillets, materials, and how it should be adjustable.';
    input.focus();
  }
}

async function generate() {
  const prompt = document.getElementById('gen-prompt').value.trim();
  if (!prompt) return;
  const engine = document.getElementById('gen-engine')?.value || 'auto';
  let autoNote = '';
  // Edits of the current part always go to the AI editor (DeepCAD only makes new parts).
  // Auto goes to the Parametric AI (test-built, with real dataset parts as its backup); the
  // DeepCAD route is used only when chosen, because it returned plain plates for objects
  // like "a desk stand".
  if (!partSession.length && engine === 'deepcad') {
    const outcome = await runDeepcad({ prompt, auto: false }, {
      button: document.getElementById('gen-btn'),
      busyLabel: 'Generating',
      idleLabel: 'Generate FeatureScript',
      prompt,
    });
    if (outcome.done) return;
    autoNote = outcome.unavailable
      ? `Warning: the DeepCAD model is unavailable right now (its free monthly credits may be used up, or it is restarting), so Parametric AI made this part instead. `
      : `Auto used Parametric AI because ${outcome.reason}. `;
  }
  // A follow-up on the current part is an edit: send the part so the AI changes it.
  const progressId = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const body = partSession.length ? { prompt, history: partSession.slice(-4), progressId, source: 'site' } : { prompt, progressId, source: 'site' };
  const stopProgress = watchProgress(progressId);

  const btn = document.getElementById('gen-btn');
  btn.innerHTML = '<div class="spinner"></div><span>Generating</span>';
  btn.disabled = true;
  setStatus('gen-status', `${autoNote}Calling CAD AI...`, 'loading');
  setThinking('gen', '');

  try {
    console.log('[generate] outgoing body', body);
    const r = await readGenerateResponse(fetch('/generate', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(body)
    }), progressId);
    const data = r.data || {};
    if (!r.ok) throw new Error(data.error || 'Generation failed');
    setOutput('gen-output', data.code, 'copy-btn', data.generationId);
    setThinking('gen', data.thinking || '');
    if (data.code && data.generationMode !== 'edit_not_applied') rememberPart(prompt, data);
    if (data.code) verifyGeneratedCode();
    const simplified = data.completionLevel === 'simplified' || data.generationMode === 'multi_key_simplified' || data.generationMode === 'gear_template_fallback';
    const repaired = data.completionLevel === 'repaired' || data.generationMode === 'multi_key_repaired';
    const partial = data.completionLevel === 'partial';
    // Problems with the part, and parts that are not the AI's own design, are said up front.
    const caution = (data.warnings || []).find(w => /^(Check this part|The AI's attempts kept|AI generation was unavailable|Closest real DeepCAD part)/.test(w));
    const statusMessage = data.generationMode === 'edit_applied'
      ? `Updated "${data.featureLabel}": ${prompt} - ${databaseStatusText(data.database)}`
      : data.generationMode === 'edit_not_applied'
      ? (data.warnings?.[0] || 'That change could not be made in a way that builds; your part is unchanged.')
      : simplified
      ? `Generated simplified "${data.featureLabel}" - ${databaseStatusText(data.database)}`
      : repaired
      ? `Generated repaired "${data.featureLabel}" - ${databaseStatusText(data.database)}`
      : partial
      ? `Generated partial "${data.featureLabel}" - ${databaseStatusText(data.database)}`
      : `Generated "${data.featureLabel}" - ${databaseStatusText(data.database)}`;
    setStatus('gen-status', caution ? `Generated "${data.featureLabel}". ${caution}` : autoNote + statusMessage, !data.code ? 'error' : caution ? 'warn' : 'ok');
    showRunModal({
      title: simplified ? 'Generation simplified' : repaired ? 'Generation repaired' : partial ? 'Generation partial' : 'Generation complete',
      ok: Boolean(data.code),
      message: autoNote + (simplified
        ? `Generated simplified "${data.featureLabel}". ${data.warnings?.join(' | ') || 'The fallback path simplified the model to preserve compile safety and editability.'}`
        : repaired
        ? `Generated repaired "${data.featureLabel}". ${data.warnings?.join(' | ') || 'Validator-guided repair was applied.'}`
        : partial
        ? `Generated partial "${data.featureLabel}". ${data.omissions?.join(' | ') || 'Some features were safely omitted.'}`
        : `Generated "${data.featureLabel}". ${databaseStatusText(data.database)}.`),
      createdAt: data.createdAt,
      database: data.database,
      generationId: data.generationId,
      prompt,
      learning: data.learning,
      orchestration: data.orchestration,
      outputKind: 'generation',
    });
  } catch (e) {
    setThinking('gen', '');
    setStatus('gen-status', `Error: ${e.message}`, 'error');
    showRunModal({
      title: 'Generation failed',
      ok: false,
      message: e.message,
      createdAt: new Date().toISOString(),
      prompt,
      orchestration: null,
      outputKind: 'generation',
    });
  } finally {
    stopProgress();
    btn.textContent = 'Generate FeatureScript';
    btn.disabled = false;
  }
}

// The answer to /generate, even when the connection dropped or a proxy answered with an HTML
// error page: the server keeps each finished answer under its progress id for a while, so this
// asks for it there. Returns { ok, status, data } or throws a plain-language error.
async function readGenerateResponse(request, progressId) {
  let response = null;
  try {
    response = await request;
    const text = await response.text();
    const data = JSON.parse(text);
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    console.warn('[generate] no JSON answer, asking the progress store', response?.status, err?.message);
  }
  const started = Date.now();
  while (Date.now() - started < 5 * 60 * 1000) {
    try {
      const r = await fetch(`/progress/${progressId}`);
      const p = r.ok ? await r.json() : null;
      if (p && p.known === false) {
        throw new Error('The server restarted while making your part (a new version was being deployed, or the free server ran out of memory). Please press Generate again.');
      }
      if (p?.done && p.result) return { ok: p.result.status < 400, status: p.result.status, data: p.result.body };
    } catch (err) {
      if (/server restarted/.test(err.message)) throw err;
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  throw new Error(`The server did not answer${response ? ` (HTTP ${response.status})` : ''}. Please press Generate again.`);
}

// Shows the server's real steps ("Writing FeatureScript", "Test-building the part",
// "Found a problem: ...") while a part is generated. Returns a function that stops it.
function watchProgress(progressId) {
  const list = document.getElementById('gen-progress');
  if (!list) return () => {};
  let stopped = false;
  let shown = [];
  const openSteps = new Set(); // steps the user expanded stay expanded as new ones arrive
  list.replaceChildren();
  list.hidden = false;
  const render = (steps, finished) => {
    if (!steps.length || steps.join('\n') === shown.join('\n') && !finished) return;
    shown = steps;
    list.replaceChildren(...steps.filter(step => step !== 'Done').map((step, index, all) => {
      const item = document.createElement('li');
      const text = document.createElement('span');
      text.className = 'step-text';
      text.textContent = step;
      item.append(text);
      if (/^Found a problem|^Fixing/.test(step)) item.classList.add('problem');
      else if (index === all.length - 1 && !finished) item.classList.add('active');
      // Long steps (the problem the test build found) show two lines; a click shows all of it.
      if (step.length > 140) {
        const more = document.createElement('span');
        more.className = 'step-more';
        more.textContent = openSteps.has(step) ? 'less' : 'more';
        item.append(more);
        item.classList.add('long');
        if (openSteps.has(step)) item.classList.add('open');
        item.onclick = () => {
          if (openSteps.has(step)) openSteps.delete(step); else openSteps.add(step);
          item.classList.toggle('open');
          more.textContent = item.classList.contains('open') ? 'less' : 'more';
        };
      }
      return item;
    }));
  };
  const poll = async () => {
    if (stopped) return;
    try {
      const r = await fetch(`/progress/${progressId}`);
      if (r.ok) render((await r.json()).steps || [], false);
    } catch { /* the next poll will try again */ }
    if (!stopped) setTimeout(poll, 1200);
  };
  setTimeout(poll, 400);
  return async () => {
    stopped = true;
    try {
      const r = await fetch(`/progress/${progressId}`);
      if (r.ok) render((await r.json()).steps || [], true);
    } catch { /* keep what is shown */ }
  };
}

async function debugCode() {
  const code   = document.getElementById('debug-code').value.trim();
  const errors = document.getElementById('debug-errors').value.trim();
  if (!code) return;

  setStatus('debug-status', 'Analyzing and fixing...', 'loading');
  document.getElementById('debug-explanation').classList.remove('show');

  try {
    const r = await fetch('/debug', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ code, errors, generationId: debugSourceGenerationId })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Debug failed');

    const issues = data.validation?.issues || [];
    const issueText = issues.length
      ? `\n\nThe validator found ${issues.length} problem${issues.length === 1 ? '' : 's'}:\n${issues.map(i => `• ${i.line ? `Line ${i.line}: ` : ''}${i.message}`).join('\n')}`
      : '';
    const expEl = document.getElementById('debug-explanation');
    expEl.textContent = `${data.explanation || ''}${issueText}`;
    expEl.classList.add('show');

    setOutput('debug-output', data.fixed, 'debug-copy-btn');
    const valid = data.validation?.ok !== false;
    let statusText;
    let statusTone;
    if (data.assistantUnavailable) {
      statusText = `Debug assistant unavailable — code returned unchanged${issues.length ? `; ${issues.length} problem(s) listed below` : ''}`;
      statusTone = 'error';
    } else if (!data.changed) {
      statusText = valid ? 'No changes needed — passes the validator' : 'No changes made — the validator still finds problems (see below)';
      statusTone = valid ? 'ok' : 'error';
    } else {
      statusText = valid ? 'Fixed — passes the validator' : 'Changed, but the validator still finds problems (see below)';
      statusTone = valid ? 'ok' : 'error';
    }
    setStatus('debug-status', `${statusText} - ${databaseStatusText(data.database)}`, statusTone);
    showRunModal({
      title: data.assistantUnavailable ? 'Debug assistant unavailable' : valid ? 'Debug complete' : 'Debug incomplete',
      ok: !data.assistantUnavailable && valid,
      message: data.explanation || 'FeatureScript was analyzed and fixed.',
      createdAt: data.createdAt,
      database: data.database,
      generationId: debugSourceGenerationId,
      prompt: code.slice(0, 400),
      orchestration: null,
      outputKind: 'debug',
      errorMessages: errors,
    });
  } catch (e) {
    setStatus('debug-status', `Error: ${e.message}`, 'error');
    showRunModal({
      title: 'Debug failed',
      ok: false,
      message: e.message,
      createdAt: new Date().toISOString(),
      prompt: code.slice(0, 400),
      orchestration: null,
      outputKind: 'debug',
      errorMessages: errors,
    });
  }
}

let currentImageBase64 = null, currentMime = null;
let multiImages = [];

function getImageSlotElements(source) {
  const slot = source?.closest?.('.image-slot');
  if (!slot) return null;

  return {
    slot,
    dropText: slot.querySelector('.drop-text'),
    preview: slot.querySelector('.img-preview'),
    input: slot.querySelector('.img-input'),
    prompt: slot.querySelector('.slot-prompt')
  };
}

function formatAnalyzeDescription(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/([^\n])\n(?=[^\n])/g, '$1 ')
    .trim();
}

function updateAnalyzeDescription(text, isPlaceholder = false) {
  const descEl = document.getElementById('analyze-desc');
  descEl.textContent = isPlaceholder ? text : formatAnalyzeDescription(text);
  descEl.style.fontStyle = isPlaceholder ? 'italic' : 'normal';
  descEl.style.color = isPlaceholder ? 'var(--muted)' : 'var(--text)';
}

function syncSlotLabels() {
  document.querySelectorAll('#image-slots-container .image-slot').forEach((slot, index) => {
    slot.dataset.index = String(index);

    const title = slot.querySelector('.slot-title');
    if (title) title.textContent = `Image ${index + 1}`;

    const removeBtn = slot.querySelector('.slot-remove-btn');
    if (removeBtn) removeBtn.style.display = index === 0 ? 'none' : 'inline-flex';
  });
}

function collectMultiImages() {
  return Array.from(document.querySelectorAll('#image-slots-container .image-slot'))
    .map(slot => {
      const index = Number(slot.dataset.index);
      const prompt = slot.querySelector('.slot-prompt')?.value.trim() || '';
      const image = multiImages[index];

      if (!image?.imageBase64) return null;
      return { ...image, context: prompt };
    })
    .filter(Boolean);
}

function handleFile(file, source) {
  if (!file || !file.type.startsWith('image/')) return;

  const els = getImageSlotElements(source);
  if (!els) {
    currentMime = file.type;
    const reader = new FileReader();
    reader.onload = e => {
      currentImageBase64 = e.target.result.split(',')[1];
    };
    reader.readAsDataURL(file);
    return;
  }

  const index = Number(els.slot.dataset.index);
  const reader = new FileReader();
  reader.onload = e => {
    const dataUrl = e.target.result;
    multiImages[index] = {
      imageBase64: dataUrl.split(',')[1],
      mimeType: file.type
    };

    if (els.dropText) els.dropText.style.display = 'none';
    if (els.preview) {
      els.preview.src = dataUrl;
      els.preview.style.display = 'block';
    }

    if (index === 0) {
      currentImageBase64 = multiImages[index].imageBase64;
      currentMime = file.type;
    }
  };
  reader.readAsDataURL(file);
}

function handleDrop(e, dropZone) {
  e.preventDefault();
  if (dropZone) dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file, dropZone);
}

function addImageSlot() {
  const container = document.getElementById('image-slots-container');
  const currentCount = container.querySelectorAll('.image-slot').length;
  if (currentCount >= 4) {
    setStatus('analyze-status', 'You can upload up to 4 images.', 'error');
    return;
  }

  const slot = document.createElement('div');
  slot.className = 'image-slot';
  slot.innerHTML = `
    <div class="slot-header">
      <div class="card-label slot-title">Image ${currentCount + 1}</div>
      <button type="button" class="slot-remove-btn" onclick="removeImageSlot(this)">Remove</button>
    </div>
    <div class="image-drop drop-zone"
         onclick="this.querySelector('.img-input').click()"
         ondragover="event.preventDefault(); this.classList.add('drag-over')"
         ondragleave="this.classList.remove('drag-over')"
         ondrop="handleDrop(event, this)">
      <input type="file" class="img-input" accept="image/*" onchange="handleFile(this.files[0], this)" style="display:none;">
      <div class="drop-text">
        Click or drag an image here<br>
        <small style="color:var(--muted)">Add another reference angle, drawing, or dimension sheet</small>
      </div>
      <img class="img-preview" style="display:none; max-width:100%; margin-top:10px;" alt="Preview">
    </div>
    <p class="card-label" style="margin-top:10px; font-size: 0.85rem;">Image Label / Specifics</p>
    <input type="text" class="slot-prompt" placeholder="e.g. Side view dimensions or 'Use this hole spacing'">
  `;

  container.appendChild(slot);
  syncSlotLabels();
  requestAnimationFrame(() => slot.classList.add('slot-visible'));
}

function removeImageSlot(button) {
  const slot = button.closest('.image-slot');
  if (!slot) return;

  const index = Number(slot.dataset.index);
  multiImages.splice(index, 1);
  slot.remove();
  syncSlotLabels();
}

async function analyzeImg() {
  return analyzeMultiImg();
}

async function analyzeMultiImg() {
  const images = collectMultiImages();
  if (images.length === 0) {
    setStatus('analyze-status', 'Please upload at least one image.', 'error');
    return;
  }

  const globalPrompt = document.getElementById('global-prompt')?.value.trim() || '';
  setStatus('analyze-status', 'Analyzing images...', 'loading');
  updateAnalyzeDescription('Analyzing...', true);
  setThinking('analyze', '');

  try {
    const r = await fetch('/analyze-multi', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ images, globalPrompt })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Analysis failed');

    updateAnalyzeDescription(data.description);
    setOutput('analyze-output', data.code, 'analyze-copy-btn', data.generationId);
    setThinking('analyze', data.thinking || '');
    const visionNote = data.visionUnavailable
      ? (globalPrompt ? 'Image analysis is unavailable, so this was generated from your text only.' : 'Image analysis is unavailable, so this is only a placeholder part. Add a text description, or configure the vision model.')
      : '';
    setStatus(
      'analyze-status',
      data.visionUnavailable
        ? `${visionNote} "${data.featureLabel}" - ${databaseStatusText(data.database)}`
        : `Generated "${data.featureLabel}" - ${databaseStatusText(data.database)}`,
      data.visionUnavailable ? 'error' : 'ok',
    );
    showRunModal({
      title: data.visionUnavailable ? 'Image analysis unavailable' : 'Image generation complete',
      ok: !data.visionUnavailable,
      message: data.visionUnavailable ? `${visionNote} Returned "${data.featureLabel}".` : `Generated "${data.featureLabel}". ${databaseStatusText(data.database)}.`,
      createdAt: data.createdAt,
      database: data.database,
      generationId: data.generationId,
      prompt: globalPrompt,
      learning: data.learning,
      outputKind: 'image',
    });
  } catch (e) {
    setStatus('analyze-status', `Error: ${e.message}`, 'error');
    updateAnalyzeDescription('Analysis failed.', true);
    setThinking('analyze', '');
    showRunModal({
      title: 'Image generation failed',
      ok: false,
      message: e.message,
      createdAt: new Date().toISOString(),
      prompt: globalPrompt,
      outputKind: 'image',
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('gen-prompt').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.ctrlKey) generate();
  });

  syncSlotLabels();
  const firstSlot = document.querySelector('#image-slots-container .image-slot');
  if (firstSlot) firstSlot.classList.add('slot-visible');

  document.getElementById('gen-engine')?.addEventListener('change', updateEngineHint);
  loadRuntimeConfig();
  countUsage('visit');

  // Restore auth state on load
  authInit();
});

// ─── Auth ────────────────────────────────────────────────────────────────────

let _authMode = 'login'; // 'login' | 'signup'

function authInit() {
  const token = localStorage.getItem('cad_token');
  const username = localStorage.getItem('cad_username');
  updateUserBar(token && username ? username : null);
}

function getAuthToken() { return localStorage.getItem('cad_token') || null; }
// A random id this browser keeps, so the usage counts see one person however often the page is
// reloaded (the server stores only a hash of it). The site owner's browser is marked by opening
// the private stats page, and is then left out of the counts.
function visitorHeaders() {
  const headers = {};
  try {
    let id = localStorage.getItem('cadai-visitor');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id || '')) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '');
      localStorage.setItem('cadai-visitor', id);
    }
    headers['X-CadAi-Visitor'] = id;
    if (localStorage.getItem('cadai-owner') === '1') headers['X-CadAi-Owner'] = '1';
  } catch { /* storage blocked: counted as not from a browser */ }
  return headers;
}

function getAuthHeaders() {
  const t = getAuthToken();
  const base = { 'Content-Type': 'application/json', ...visitorHeaders() };
  return t ? { ...base, 'Authorization': `Bearer ${t}` } : base;
}

function updateUserBar(username) {
  const nameEl = document.getElementById('user-bar-name');
  const btn = document.getElementById('user-bar-btn');
  const histBtn = document.getElementById('history-btn');
  if (username) {
    nameEl.textContent = `@${username}`;
    nameEl.style.display = 'inline';
    btn.textContent = 'Sign Out';
    histBtn.style.display = 'inline-block';
  } else {
    nameEl.style.display = 'none';
    btn.textContent = 'Sign In';
    histBtn.style.display = 'none';
  }
}

function userBarClick() {
  if (getAuthToken()) {
    localStorage.removeItem('cad_token');
    localStorage.removeItem('cad_username');
    updateUserBar(null);
  } else {
    openAuthModal('login');
  }
}

function openAuthModal(mode = 'login') {
  _authMode = mode;
  document.getElementById('auth-error').style.display = 'none';
  document.getElementById('auth-username').value = '';
  document.getElementById('auth-password').value = '';
  document.getElementById('auth-modal-title').textContent = mode === 'signup' ? 'Create Account' : 'Sign In';
  document.getElementById('auth-modal-sub').textContent = mode === 'signup'
    ? 'Pick a username — no email needed.' : 'No email required.';
  document.getElementById('auth-submit-btn').textContent = mode === 'signup' ? 'Create Account' : 'Sign In';
  document.getElementById('auth-switch-text').textContent = mode === 'signup'
    ? 'Already have an account? Sign in' : "Don't have an account? Sign up";
  const modal = document.getElementById('auth-modal');
  modal.style.display = 'flex';
  setTimeout(() => document.getElementById('auth-username').focus(), 50);
}

function closeAuthModal() {
  document.getElementById('auth-modal').style.display = 'none';
}

function toggleAuthMode() {
  openAuthModal(_authMode === 'login' ? 'signup' : 'login');
}

async function authSubmit() {
  const username = document.getElementById('auth-username').value.trim();
  const password = document.getElementById('auth-password').value;
  const errEl = document.getElementById('auth-error');
  const btn = document.getElementById('auth-submit-btn');
  errEl.style.display = 'none';

  if (!username || !password) { showAuthError('Enter username and password.'); return; }

  btn.disabled = true;
  btn.textContent = 'Please wait…';
  try {
    const r = await fetch(`/auth/${_authMode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await r.json();
    if (!r.ok) { showAuthError(data.error || 'Something went wrong.'); return; }
    localStorage.setItem('cad_token', data.token);
    localStorage.setItem('cad_username', data.user.username);
    updateUserBar(data.user.username);
    closeAuthModal();
  } catch (e) {
    showAuthError('Network error — is the server running?');
  } finally {
    btn.disabled = false;
    btn.textContent = _authMode === 'signup' ? 'Create Account' : 'Sign In';
  }
}

function showAuthError(msg) {
  const el = document.getElementById('auth-error');
  el.textContent = msg;
  el.style.display = 'block';
}

// Handle Enter key in auth modal
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && document.getElementById('auth-modal').style.display === 'flex') {
    authSubmit();
  }
  if (e.key === 'Escape') {
    closeAuthModal();
    closeHistory();
  }
});

// ─── History ─────────────────────────────────────────────────────────────────

async function openHistory() {
  const drawer = document.getElementById('history-drawer');
  drawer.classList.add('show');
  const list = document.getElementById('history-list');
  list.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">Loading…</p>';

  try {
    const r = await fetch('/history', { headers: getAuthHeaders() });
    if (r.status === 401) {
      list.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">Sign in to see your history.</p>';
      return;
    }
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Failed');
    if (!data.history?.length) {
      list.innerHTML = '<p style="color:var(--muted); font-size:0.85rem;">No generations yet. Generate something first!</p>';
      return;
    }
    list.innerHTML = data.history.map(h => `
      <div onclick="loadHistoryItem(${JSON.stringify(JSON.stringify(h)).replace(/\\/g, '\\\\')})">
        <div class="timestamp">
          ${new Date(h.created_at).toLocaleString()} · ${h.shape_type || 'CUSTOM'}
          ${h.user_rating ? ` · ${'★'.repeat(h.user_rating)}` : ''}
        </div>
        <div class="prompt">${escHtml(h.prompt || '(no prompt)')}</div>
      </div>`).join('');
  } catch (e) {
    list.innerHTML = `<p style="color:#ef4444; font-size:0.85rem;">Error: ${e.message}</p>`;
  }
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function closeHistory() {
  document.getElementById('history-drawer').classList.remove('show');
}

function loadHistoryItem(jsonStr) {
  try {
    const h = JSON.parse(jsonStr);
    if (h.featurescript) {
      setOutput('gen-output', h.featurescript, 'copy-btn');
      document.getElementById('gen-status').textContent = `Loaded from history: ${h.prompt || ''}`;
      document.getElementById('gen-status').className = 'status show ok';
      switchTab('generate');
      closeHistory();
    }
  } catch { /* ignore */ }
}


// ── Send to Onshape (public/onshape-connect.js, server: onshapeApp.js) ──
// Adds the generated feature straight into a Part Studio of the user's: a Feature Studio is
// made with the code and the feature is added at its default sizes; Onshape says if it built.
window.CadAiOnshape?.status();
async function sendToOnshape() {
  const code = document.getElementById('gen-output').textContent;
  if (!/defineFeature\s*\(/.test(code)) return;
  const onshape = window.CadAiOnshape;
  if (!(await onshape.status())) {
    setStatus('gen-status', 'Sending to Onshape is not set up on this server yet. Copy the code and paste it into a Feature Studio instead.', 'warn');
    return;
  }
  const saved = localStorage.getItem('cadAiOnshapeTarget') || '';
  let target = onshape.parseUrl(saved);
  if (!target) {
    const url = window.prompt('Open the Part Studio in Onshape, copy the address bar and paste it here:', saved);
    target = onshape.parseUrl(url);
    if (!target) { if (url) setStatus('gen-status', 'That is not a Part Studio address (it should contain /documents/.../w/.../e/...).', 'error'); return; }
    localStorage.setItem('cadAiOnshapeTarget', url.trim());
  }
  const btn = document.getElementById('send-onshape-btn');
  btn.disabled = true;
  setStatus('gen-status', onshape.grant() ? 'Adding the part to your Onshape Part Studio...' : 'Sign in to Onshape in the window that opened...', 'loading');
  try {
    const label = partSession[partSession.length - 1]?.featureLabel || '';
    const result = await onshape.insert({ code, name: label, target });
    setStatus('gen-status', result.message, result.ok ? 'ok' : 'error');
    if (result.ok) countUsage('add_to_onshape');
  } catch (e) {
    if (/not a Part Studio|Open a Part Studio|404/.test(e.message)) localStorage.removeItem('cadAiOnshapeTarget');
    setStatus('gen-status', `Could not send to Onshape: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}
