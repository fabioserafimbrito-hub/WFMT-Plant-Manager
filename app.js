(function () {
  const CONFIG = window.FMT_CONFIG;
  const STORAGE_KEY = "fmt_command_cockpit_v1";
  const CLOUD_DOC_PATH = "state/main";
  let state = loadState();
  let selectedReportId = null;
  let actionFilter = "open";
  const ACTION_IMPACT_TYPES = ["Cliente", "Prazo", "Qualidade", "Custo", "EBITDA", "Cultura", "Pessoas", "Capacidade", "Segurança", "Outro"];
  const ACTION_SOURCE_TYPES = ["Manual", "Checkpoint", "Reunião", "KPI", "Playbook"];
  const ACTION_STATUSES = ["Aberta", "Em curso", "Bloqueada", "Escalada", "Fechada"];
  const ACTION_PRIORITIES = ["Normal", "Alta", "Crítica"];
  let applyingRemoteState = false;
  let pendingCloudTimer = null;
  let unsubscribeCloud = null;
  const syncState = {
    enabled: false,
    ready: false,
    user: null,
    auth: null,
    db: null,
    lastCloudSave: null,
    lastCloudLoad: null,
    status: "Local"
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function uid(prefix = "id") {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function todayISO() {
    return new Date().toISOString().slice(0, 10);
  }

  function currentTime() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function getDayName(date = new Date()) {
    return ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"][date.getDay()];
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      return { ...defaultState(), ...JSON.parse(raw) };
    } catch (error) {
      console.error(error);
      return defaultState();
    }
  }

  function defaultState() {
    return {
      actions: [],
      reports: [],
      customTopics: {},
      active: null,
      lastOpened: new Date().toISOString()
    };
  }

  function saveState(options = {}) {
    state.lastOpened = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    if (!options.localOnly && !applyingRemoteState) scheduleCloudSave();
  }

  function saveLocalOnly() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function formatDate(value) {
    if (!value) return "Sem prazo";
    const [y, m, d] = value.split("-");
    return `${d}/${m}/${y}`;
  }

  function isOverdue(action) {
    if (!action.due || action.status === "Fechada") return false;
    const today = todayISO();
    return action.due < today;
  }

  function toast(message) {
    const el = $("#toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function checkpointOptions() {
    return Object.values(CONFIG.checkpoints).sort((a, b) => `${a.day}${a.time}${a.title}`.localeCompare(`${b.day}${b.time}${b.title}`));
  }

  function checkpointById(id) {
    return CONFIG.checkpoints[id] || CONFIG.checkpoints.daily_kpi;
  }

  function checkpointTitle(id) {
    return id ? checkpointById(id).title : "Manual";
  }

  function areaNameById(id) {
    const area = (CONFIG.areas || []).find((a) => a.id === id);
    return area ? area.name : (id || "Sem área");
  }

  function inferAreaFromCheckpoint(checkpointId, source = "") {
    const cp = checkpointId ? checkpointById(checkpointId) : null;
    const category = cp?.category || "";
    const text = `${cp?.title || ""} ${source || ""}`.toLowerCase();
    if (checkpointId === "engineering_design" || checkpointId === "engineering_process_owner" || category === "engineering") return "engineering";
    if (checkpointId === "customer_service" || category === "customer") return "customer_service";
    if (checkpointId === "pmo_planning" || category === "planning") return "pmo";
    if (checkpointId === "tool_services_logistics" || category === "logistics" || text.includes("logistic")) return "logistics";
    if (checkpointId === "soft_hard_pcd" || text.includes("soft") || text.includes("hard") || text.includes("pcd")) return "operations";
    if (checkpointId === "maintenance_tool_management" || text.includes("manutenção") || text.includes("maintenance")) return "maintenance";
    if (checkpointId === "operations_process_owner" || category === "operations") return "operations";
    if (checkpointId === "vp_biweekly" || category === "vp") return "governance";
    return "";
  }

  function inferSourceType(action = {}) {
    if (action.sourceType) return action.sourceType;
    const cp = action.checkpointId ? checkpointById(action.checkpointId) : null;
    if (cp?.type === "meeting") return "Reunião";
    if (action.source && action.source !== "Manual") return "Checkpoint";
    return "Manual";
  }

  function inferImpactType(action = {}) {
    if (action.impactType) return action.impactType;
    const text = `${action.impact || ""} ${action.title || ""}`.toLowerCase();
    if (text.includes("cliente") || text.includes("customer") || text.includes("otd")) return "Cliente";
    if (text.includes("prazo") || text.includes("atras") || text.includes("lead time")) return "Prazo";
    if (text.includes("qualidade") || text.includes("nc") || text.includes("reclama")) return "Qualidade";
    if (text.includes("custo") || text.includes("material") || text.includes("sucata") || text.includes("retrab")) return "Custo";
    if (text.includes("ebitda") || text.includes("produtiv") || text.includes("horas")) return "EBITDA";
    if (text.includes("cultura") || text.includes("ownership") || text.includes("não é comigo")) return "Cultura";
    if (text.includes("capacidade") || text.includes("gargalo") || text.includes("oee")) return "Capacidade";
    return "";
  }

  function normalizeAction(action = {}) {
    const checkpointId = action.checkpointId || "";
    const source = action.source || (checkpointId ? checkpointTitle(checkpointId) : "Manual");
    const sourceType = inferSourceType({ ...action, checkpointId, source });
    const area = action.area || inferAreaFromCheckpoint(checkpointId, source);
    const impactType = inferImpactType(action);
    return {
      ...action,
      id: action.id || uid("action"),
      source,
      sourceType,
      checkpointId,
      area,
      impactType,
      status: action.status || "Aberta",
      priority: action.priority || "Normal",
      createdAt: action.createdAt || new Date().toISOString(),
      updatedAt: action.updatedAt || action.createdAt || new Date().toISOString()
    };
  }

  function priorityRank(value) {
    return { "Crítica": 3, "Alta": 2, "Normal": 1 }[value] || 0;
  }

  function dateOnly(value) {
    return value ? String(value).slice(0, 10) : "";
  }

  function init() {
    $("#appMotto").textContent = CONFIG.app.motto;
    bindNavigation();
    bindStaticActions();
    renderAll();
    initFirebaseSync();
    registerSW();
  }

  function registerSW() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("service-worker.js").catch(console.warn);
    }
  }

  function bindNavigation() {
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => openTab(btn.dataset.tab));
    });
    $$('[data-open-tab]').forEach((btn) => {
      btn.addEventListener("click", () => openTab(btn.dataset.openTab));
    });
  }

  function openTab(tab) {
    $$(".tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tab));
    $$(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `tab-${tab}`));
    if (tab === "checkpoint") renderCheckpoint();
    if (tab === "actions") renderActions();
    if (tab === "radar") renderRadar();
    if (tab === "reports") renderReports();
    if (tab === "config") renderConfig();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function bindStaticActions() {
    $("#startRecommendedBtn").addEventListener("click", () => startCheckpoint(getRecommendedCheckpointId()));
    $("#startSelectedCheckpointBtn").addEventListener("click", () => startCheckpoint($("#checkpointSelect").value));
    $("#printAgendaBtn").addEventListener("click", () => window.print());
    $("#discardDraftBtn").addEventListener("click", discardDraft);
    $("#addTopicBtn").addEventListener("click", addTopic);
    $("#addKpiBtn").addEventListener("click", addKpi);
    $("#addManualActionBtn").addEventListener("click", () => showActionEditor("session"));
    $("#newGlobalActionBtn").addEventListener("click", () => showActionEditor("global"));
    $("#saveDraftBtn").addEventListener("click", () => { collectActiveFromDOM(); saveState(); toast("Rascunho guardado."); });
    $("#validateCheckpointBtn").addEventListener("click", () => validateAndShow());
    $("#closeCheckpointBtn").addEventListener("click", closeCheckpoint);
    $("#copyReportBtn").addEventListener("click", copySelectedReport);
    $("#shareReportBtn").addEventListener("click", shareSelectedReport);
    $("#downloadReportBtn").addEventListener("click", downloadSelectedReport);
    $("#exportAllBtn").addEventListener("click", exportAllData);
    $("#importDataBtn").addEventListener("click", toggleImportData);
    $("#saveCustomTopicBtn").addEventListener("click", saveCustomTopic);
    $("#clearDataBtn").addEventListener("click", clearLocalData);
    const signInBtn = $("#cloudSignInBtn");
    const registerBtn = $("#cloudRegisterBtn");
    const signOutBtn = $("#cloudSignOutBtn");
    const pushBtn = $("#cloudPushBtn");
    const pullBtn = $("#cloudPullBtn");
    const mergeBtn = $("#cloudMergeBtn");
    if (signInBtn) signInBtn.addEventListener("click", () => cloudSignIn(false));
    if (registerBtn) registerBtn.addEventListener("click", () => cloudSignIn(true));
    if (signOutBtn) signOutBtn.addEventListener("click", cloudSignOut);
    if (pushBtn) pushBtn.addEventListener("click", () => pushStateToCloud(true));
    if (pullBtn) pullBtn.addEventListener("click", () => pullStateFromCloud(false));
    if (mergeBtn) mergeBtn.addEventListener("click", () => pullStateFromCloud(true));
    bindActionFilterControls();
    $("#generateCultureReportBtn").addEventListener("click", generateCultureReport);
    $("#installHelpBtn").addEventListener("click", () => {
      showModal("Instalação iOS", `<p>Publica no GitHub Pages, abre o link no Safari, toca em <strong>Partilhar</strong> e escolhe <strong>Adicionar ao ecrã principal</strong>.</p><p>A app guarda os dados localmente no iPhone.</p>`);
    });
    $$(".filter").forEach((btn) => {
      btn.addEventListener("click", () => {
        actionFilter = btn.dataset.actionFilter;
        $$(".filter").forEach((b) => b.classList.toggle("active", b === btn));
        renderActions();
      });
    });
  }

  function bindActionFilterControls() {
    const ids = [
      "actionSearch", "actionOwnerFilter", "actionSourceTypeFilter", "actionCheckpointFilter", "actionAreaFilter",
      "actionPriorityFilter", "actionStatusFilter", "actionImpactFilter", "actionDueFromFilter", "actionDueToFilter",
      "actionCreatedFromFilter", "actionCreatedToFilter", "actionLazaroFilter", "actionSortFilter"
    ];
    ids.forEach((id) => {
      const el = $(`#${id}`);
      if (!el) return;
      el.addEventListener("input", renderActions);
      el.addEventListener("change", renderActions);
    });
    const reset = $("#resetActionFiltersBtn");
    if (reset) reset.addEventListener("click", resetActionFilters);
    const copy = $("#copyFilteredActionsBtn");
    if (copy) copy.addEventListener("click", copyFilteredActions);
    const download = $("#downloadFilteredActionsBtn");
    if (download) download.addEventListener("click", downloadFilteredActionsCsv);
  }

  function renderAll() {
    renderSelects();
    renderToday();
    renderAgenda();
    renderCheckpoint();
    renderActions();
    renderRadar();
    renderReports();
    renderConfig();
  }

  function renderSelects() {
    const options = checkpointOptions().map((c) => `<option value="${c.id}">${c.day} ${c.time} — ${escapeHtml(c.title)}</option>`).join("");
    $("#checkpointSelect").innerHTML = options;
    $("#configCheckpointSelect").innerHTML = options;
    const actionCp = $("#actionCheckpointFilter");
    if (actionCp) actionCp.innerHTML = `<option value="">Todas</option>${options}`;
    const actionArea = $("#actionAreaFilter");
    if (actionArea) {
      const areaOptions = [`<option value="">Todas</option>`, `<option value="operations">Operações</option>`, `<option value="governance">Governance</option>`]
        .concat((CONFIG.areas || []).map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`))
        .join("");
      actionArea.innerHTML = areaOptions;
    }
    const impact = $("#actionImpactFilter");
    if (impact) impact.innerHTML = `<option value="">Todos</option>${ACTION_IMPACT_TYPES.map((x) => `<option>${x}</option>`).join("")}`;
  }

  function getRecommendedCheckpointId() {
    const dayName = getDayName();
    const agendaDay = CONFIG.agenda.find((d) => d.day === dayName) || CONFIG.agenda[0];
    if (!agendaDay) return "daily_kpi";
    const now = currentTime();
    const next = agendaDay.items.find((item) => /^\d{2}:\d{2}$/.test(item.time) && item.time >= now) || agendaDay.items[0];
    return next.checkpointId;
  }

  function renderToday() {
    const dayName = getDayName();
    const agendaDay = CONFIG.agenda.find((d) => d.day === dayName) || CONFIG.agenda[0];
    const openActions = state.actions.filter((a) => a.status !== "Fechada");
    const overdue = openActions.filter(isOverdue);
    const critical = openActions.filter((a) => a.priority === "Crítica");
    const openReportsToday = state.reports.filter((r) => (r.date || "").slice(0, 10) === todayISO()).length;

    $("#todayTitle").textContent = `${dayName} — ${agendaDay ? agendaDay.items[0].title : "Comando"}`;
    $("#todaySummary").textContent = "Comanda o dia por checkpoints: preparar, reunir, decidir, cobrar, comunicar e aprender.";
    $("#todayStats").innerHTML = [
      [openActions.length, "ações abertas"],
      [overdue.length, "ações atrasadas"],
      [critical.length, "críticas"],
      [openReportsToday, "checkpoints fechados hoje"]
    ].map(([value, label]) => `<div class="stat"><strong>${value}</strong><span>${label}</span></div>`).join("");

    const items = agendaDay?.items || [];
    $("#todayTimeline").innerHTML = items.map((item) => timelineHtml(item)).join("") || `<p class="muted">Sem agenda configurada para hoje.</p>`;
    $$("#todayTimeline .start-cp").forEach((btn) => btn.addEventListener("click", () => startCheckpoint(btn.dataset.checkpointId)));

    const criticalItems = [...overdue, ...critical.filter((a) => !overdue.some((o) => o.id === a.id))].slice(0, 6);
    $("#criticalActions").innerHTML = criticalItems.length ? criticalItems.map(actionHtml).join("") : `<p class="muted">Sem ações críticas/atrasadas registadas. Mantém o standard.</p>`;
    bindActionCardEvents($("#criticalActions"));
  }

  function timelineHtml(item) {
    const cp = checkpointById(item.checkpointId);
    return `<div class="timeline-item">
      <div class="timeline-time">${escapeHtml(item.time)}</div>
      <div><div class="timeline-title">${escapeHtml(item.title)}</div><div class="timeline-sub">${escapeHtml(item.subtitle || cp.output)}</div></div>
      <button class="secondary start-cp" data-checkpoint-id="${item.checkpointId}">Abrir</button>
    </div>`;
  }

  function renderAgenda() {
    $("#weekGrid").innerHTML = CONFIG.agenda.map((day) => `
      <section class="day-col">
        <div class="day-head"><strong>${day.day}</strong><span>${day.items.length} checkpoints</span></div>
        ${day.items.map((item) => {
          const cp = checkpointById(item.checkpointId);
          return `<button class="day-item ${cp.category || "command"}" data-checkpoint-id="${item.checkpointId}">
            <small>${escapeHtml(item.time)}</small>
            <h4>${escapeHtml(item.title)}</h4>
            <p>${escapeHtml(item.subtitle || cp.output)}</p>
          </button>`;
        }).join("")}
      </section>
    `).join("");
    $$("#weekGrid .day-item").forEach((btn) => btn.addEventListener("click", () => startCheckpoint(btn.dataset.checkpointId)));
  }

  function startCheckpoint(checkpointId) {
    const cp = checkpointById(checkpointId);
    const custom = state.customTopics[checkpointId] || [];
    state.active = {
      id: uid("session"),
      checkpointId,
      title: cp.title,
      startedAt: new Date().toISOString(),
      date: todayISO(),
      time: currentTime(),
      status: "Verde",
      participants: cp.participants || "",
      context: "",
      topics: [...(cp.topics || []), ...custom].map((title) => ({ id: uid("topic"), title, status: "Aberto", notes: "" })),
      kpis: [{ id: uid("kpi"), name: "", value: "", status: "Verde", deviation: "", action: "", owner: "", due: "" }],
      answers: (cp.questions || []).map((question) => ({ id: uid("answer"), question, fact: "", impact: "", proposal: "", owner: "", due: "" })),
      actions: [],
      culture: {},
      close: { decision: "", owner: "", due: "", metric: "", nextReview: "", audience: "Equipa local", phrase: "" }
    };
    saveState();
    openTab("checkpoint");
    renderCheckpoint();
    toast(`Checkpoint iniciado: ${cp.title}`);
  }

  function renderCheckpoint() {
    if (!state.active) {
      $("#checkpointEmpty").classList.remove("hidden");
      $("#checkpointWorkspace").classList.add("hidden");
      return;
    }
    const session = state.active;
    const cp = checkpointById(session.checkpointId);
    $("#checkpointEmpty").classList.add("hidden");
    $("#checkpointWorkspace").classList.remove("hidden");
    $("#activeCheckpointMeta").textContent = `${cp.day} ${cp.time} · ${cp.type === "meeting" ? "Reunião" : "Checkpoint"}`;
    $("#activeCheckpointTitle").textContent = cp.title;
    $("#activeCheckpointObjective").textContent = cp.objective;
    $("#sessionStatus").value = session.status || "Verde";
    $("#sessionParticipants").value = session.participants || "";
    $("#sessionDate").value = session.date || todayISO();
    $("#sessionTime").value = session.time || currentTime();
    $("#sessionContext").value = session.context || "";
    $("#closeDecision").value = session.close?.decision || "";
    $("#closeOwner").value = session.close?.owner || "";
    $("#closeDue").value = session.close?.due || "";
    $("#closeMetric").value = session.close?.metric || "";
    $("#closeNextReview").value = session.close?.nextReview || "";
    $("#closeAudience").value = session.close?.audience || "Equipa local";
    $("#leadershipPhrase").value = session.close?.phrase || "";
    $("#validationBox").classList.add("hidden");

    renderTopics();
    renderKpis();
    renderQuestions();
    renderSessionActions();
    renderCultureChecklist();
    bindActiveAutosave();
  }

  function bindActiveAutosave() {
    ["#sessionStatus", "#sessionParticipants", "#sessionDate", "#sessionTime", "#sessionContext", "#closeDecision", "#closeOwner", "#closeDue", "#closeMetric", "#closeNextReview", "#closeAudience", "#leadershipPhrase"].forEach((selector) => {
      const el = $(selector);
      el.oninput = () => { collectActiveFromDOM(); saveState(); };
      el.onchange = () => { collectActiveFromDOM(); saveState(); };
    });
  }

  function collectActiveFromDOM() {
    const session = state.active;
    if (!session) return;
    session.status = $("#sessionStatus").value;
    session.participants = $("#sessionParticipants").value.trim();
    session.date = $("#sessionDate").value || todayISO();
    session.time = $("#sessionTime").value || currentTime();
    session.context = $("#sessionContext").value.trim();
    session.close = {
      decision: $("#closeDecision").value.trim(),
      owner: $("#closeOwner").value.trim(),
      due: $("#closeDue").value,
      metric: $("#closeMetric").value.trim(),
      nextReview: $("#closeNextReview").value,
      audience: $("#closeAudience").value,
      phrase: $("#leadershipPhrase").value.trim()
    };
  }

  function renderTopics() {
    const container = $("#topicsList");
    container.innerHTML = state.active.topics.map((topic, index) => `
      <div class="topic-card" data-topic-index="${index}">
        <div class="topic-head">
          <span class="topic-title">${escapeHtml(topic.title)}</span>
          <button class="ghost remove-topic" data-index="${index}">Remover</button>
        </div>
        <div class="small-grid">
          <label>Estado
            <select class="topic-status">
              ${["Aberto", "Em decisão", "Ação criada", "Escalado", "Fechado"].map((s) => `<option ${topic.status === s ? "selected" : ""}>${s}</option>`).join("")}
            </select>
          </label>
          <label>Notas / pontos-chave
            <input class="topic-notes" value="${escapeHtml(topic.notes || "")}" placeholder="Número, desvio, risco ou decisão" />
          </label>
        </div>
      </div>`).join("");
    $$(".remove-topic", container).forEach((btn) => btn.addEventListener("click", () => { state.active.topics.splice(Number(btn.dataset.index), 1); saveState(); renderTopics(); }));
    $$(".topic-card", container).forEach((card) => {
      const i = Number(card.dataset.topicIndex);
      card.querySelector(".topic-status").addEventListener("change", (e) => { state.active.topics[i].status = e.target.value; saveState(); });
      card.querySelector(".topic-notes").addEventListener("input", (e) => { state.active.topics[i].notes = e.target.value; saveState(); });
    });
  }

  function addTopic() {
    const title = prompt("Novo tópico do checkpoint:");
    if (!title) return;
    state.active.topics.push({ id: uid("topic"), title: title.trim(), status: "Aberto", notes: "" });
    saveState();
    renderTopics();
  }

  function renderKpis() {
    const container = $("#kpiList");
    container.innerHTML = state.active.kpis.map((kpi, index) => {
      const statusClass = kpi.status === "Vermelho" ? "red" : kpi.status === "Amarelo" ? "yellow" : "green";
      return `<div class="kpi-card ${statusClass}" data-kpi-index="${index}">
        <div class="section-head">
          <h4>KPI ${index + 1}</h4>
          <button class="ghost remove-kpi" data-index="${index}">Remover</button>
        </div>
        <div class="form-grid">
          <label>Nome do KPI<input class="kpi-name" value="${escapeHtml(kpi.name || "")}" placeholder="Ex.: OTD, OEE, output, lead time" /></label>
          <label>Valor / número<input class="kpi-value" value="${escapeHtml(kpi.value || "")}" placeholder="Ex.: 87%, 12 pedidos bloqueados" /></label>
          <label>Estado<select class="kpi-status">${["Verde", "Amarelo", "Vermelho"].map((s) => `<option ${kpi.status === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
          <label>Desvio / causa provável<input class="kpi-deviation" value="${escapeHtml(kpi.deviation || "")}" placeholder="O que está fora do plano?" /></label>
          <label>Ação obrigatória<input class="kpi-action" value="${escapeHtml(kpi.action || "")}" placeholder="Que ação recupera o desvio?" /></label>
          <label>Dono<input class="kpi-owner" value="${escapeHtml(kpi.owner || "")}" placeholder="Dono nominal" /></label>
          <label>Prazo<input class="kpi-due" type="date" value="${escapeHtml(kpi.due || "")}" /></label>
        </div>
      </div>`;
    }).join("");
    $$(".remove-kpi", container).forEach((btn) => btn.addEventListener("click", () => { state.active.kpis.splice(Number(btn.dataset.index), 1); saveState(); renderKpis(); }));
    $$(".kpi-card", container).forEach((card) => bindKpiCard(card));
  }

  function bindKpiCard(card) {
    const i = Number(card.dataset.kpiIndex);
    const update = (e) => {
      const k = state.active.kpis[i];
      k.name = card.querySelector(".kpi-name").value.trim();
      k.value = card.querySelector(".kpi-value").value.trim();
      k.status = card.querySelector(".kpi-status").value;
      k.deviation = card.querySelector(".kpi-deviation").value.trim();
      k.action = card.querySelector(".kpi-action").value.trim();
      k.owner = card.querySelector(".kpi-owner").value.trim();
      k.due = card.querySelector(".kpi-due").value;
      saveState();
      if (e?.target?.classList?.contains("kpi-status")) renderKpis();
    };
    $$('input, textarea, select', card).forEach((el) => { el.addEventListener("input", update); el.addEventListener("change", update); });
  }

  function addKpi() {
    state.active.kpis.push({ id: uid("kpi"), name: "", value: "", status: "Verde", deviation: "", action: "", owner: "", due: "" });
    saveState();
    renderKpis();
  }

  function renderQuestions() {
    const container = $("#questionsList");
    container.innerHTML = state.active.answers.map((answer, index) => `
      <div class="question-card" data-answer-index="${index}">
        <h4>${escapeHtml(answer.question)}</h4>
        <div class="form-grid">
          <label>Facto / número<textarea class="answer-fact" placeholder="Facto + número">${escapeHtml(answer.fact || "")}</textarea></label>
          <label>Impacto<textarea class="answer-impact" placeholder="Cliente, prazo, qualidade, custo, EBITDA ou cultura">${escapeHtml(answer.impact || "")}</textarea></label>
          <label>Proposta / ação<textarea class="answer-proposal" placeholder="O que vamos fazer?">${escapeHtml(answer.proposal || "")}</textarea></label>
          <label>Dono<input class="answer-owner" value="${escapeHtml(answer.owner || "")}" placeholder="Dono nominal" /></label>
          <label>Prazo<input class="answer-due" type="date" value="${escapeHtml(answer.due || "")}" /></label>
        </div>
        <button class="secondary create-action-from-answer" data-index="${index}">Criar ação desta resposta</button>
      </div>`).join("");
    $$(".question-card", container).forEach((card) => bindQuestionCard(card));
    $$(".create-action-from-answer", container).forEach((btn) => btn.addEventListener("click", () => createActionFromAnswer(Number(btn.dataset.index))));
  }

  function bindQuestionCard(card) {
    const i = Number(card.dataset.answerIndex);
    const update = () => {
      const a = state.active.answers[i];
      a.fact = card.querySelector(".answer-fact").value.trim();
      a.impact = card.querySelector(".answer-impact").value.trim();
      a.proposal = card.querySelector(".answer-proposal").value.trim();
      a.owner = card.querySelector(".answer-owner").value.trim();
      a.due = card.querySelector(".answer-due").value;
      saveState();
    };
    $$('input, textarea, select', card).forEach((el) => { el.addEventListener("input", update); el.addEventListener("change", update); });
  }

  function createActionFromAnswer(index) {
    const a = state.active.answers[index];
    if (!a.proposal && !a.fact) {
      toast("Não há conteúdo suficiente para criar ação.");
      return;
    }
    state.active.actions.push({
      id: uid("action"),
      title: a.proposal || a.fact,
      owner: a.owner || "",
      due: a.due || "",
      impact: a.impact || "",
      source: state.active.title,
      sourceType: checkpointById(state.active.checkpointId).type === "meeting" ? "Reunião" : "Playbook",
      checkpointId: state.active.checkpointId,
      area: inferAreaFromCheckpoint(state.active.checkpointId, state.active.title),
      impactType: inferImpactType({ title: a.proposal || a.fact, impact: a.impact || "" }),
      priority: "Normal",
      status: "Aberta",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    saveState();
    renderSessionActions();
    toast("Ação criada a partir do playbook.");
  }

  function renderSessionActions() {
    const container = $("#sessionActionsList");
    container.innerHTML = state.active.actions.length ? state.active.actions.map((a, i) => actionHtml(a, i, "session")).join("") : `<p class="muted">Ainda não há ações criadas neste checkpoint.</p>`;
    bindActionCardEvents(container);
  }

  function showActionEditor(scope, action = null, index = null) {
    const isEdit = !!action;
    const base = state.active ? {
      title: "",
      owner: "",
      due: "",
      impact: "",
      priority: "Normal",
      status: "Aberta",
      source: state.active.title,
      sourceType: checkpointById(state.active.checkpointId).type === "meeting" ? "Reunião" : "Checkpoint",
      checkpointId: state.active.checkpointId,
      area: inferAreaFromCheckpoint(state.active.checkpointId, state.active.title),
      impactType: ""
    } : { title: "", owner: "", due: "", impact: "", priority: "Normal", status: "Aberta", source: "Manual", sourceType: "Manual", checkpointId: "", area: "", impactType: "" };
    const item = normalizeAction(action || base);
    const cpOptions = [`<option value="">Manual / sem reunião</option>`]
      .concat(checkpointOptions().map((c) => `<option value="${c.id}" ${item.checkpointId === c.id ? "selected" : ""}>${c.day} ${c.time} — ${escapeHtml(c.title)}</option>`))
      .join("");
    const areaOptions = [`<option value="" ${!item.area ? "selected" : ""}>Sem área</option>`, `<option value="operations" ${item.area === "operations" ? "selected" : ""}>Operações</option>`, `<option value="governance" ${item.area === "governance" ? "selected" : ""}>Governance</option>`]
      .concat((CONFIG.areas || []).map((a) => `<option value="${a.id}" ${item.area === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`))
      .join("");
    showModal(isEdit ? "Editar ação" : "Nova ação", `
      <div class="form-grid">
        <label>Ação<input id="modalActionTitle" value="${escapeHtml(item.title)}" placeholder="Ação concreta" /></label>
        <label>Dono<input id="modalActionOwner" value="${escapeHtml(item.owner)}" placeholder="Dono nominal" /></label>
        <label>Prazo<input id="modalActionDue" type="date" value="${escapeHtml(item.due)}" /></label>
        <label>Criticidade<select id="modalActionPriority">${ACTION_PRIORITIES.map((p) => `<option ${item.priority === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>
        <label>Estado<select id="modalActionStatus">${ACTION_STATUSES.map((st) => `<option ${item.status === st ? "selected" : ""}>${st}</option>`).join("")}</select></label>
        <label>Cockpit / origem<select id="modalActionSourceType">${ACTION_SOURCE_TYPES.map((st) => `<option ${item.sourceType === st ? "selected" : ""}>${st}</option>`).join("")}</select></label>
        <label>Reunião / checkpoint<select id="modalActionCheckpoint">${cpOptions}</select></label>
        <label>Área<select id="modalActionArea">${areaOptions}</select></label>
        <label>Impacto principal<select id="modalActionImpactType"><option value="" ${!item.impactType ? "selected" : ""}>Não classificado</option>${ACTION_IMPACT_TYPES.map((x) => `<option ${item.impactType === x ? "selected" : ""}>${x}</option>`).join("")}</select></label>
        <label>Impacto<input id="modalActionImpact" value="${escapeHtml(item.impact)}" placeholder="Cliente, prazo, custo, EBITDA, cultura" /></label>
      </div>
    `, () => {
      const checkpointId = $("#modalActionCheckpoint").value;
      const checkpoint = checkpointId ? checkpointById(checkpointId) : null;
      const updated = normalizeAction({
        ...item,
        id: item.id || uid("action"),
        title: $("#modalActionTitle").value.trim(),
        owner: $("#modalActionOwner").value.trim(),
        due: $("#modalActionDue").value,
        priority: $("#modalActionPriority").value,
        status: $("#modalActionStatus").value,
        sourceType: $("#modalActionSourceType").value,
        checkpointId,
        source: checkpoint ? checkpoint.title : (item.source || "Manual"),
        area: $("#modalActionArea").value || inferAreaFromCheckpoint(checkpointId, checkpoint?.title || item.source),
        impactType: $("#modalActionImpactType").value,
        impact: $("#modalActionImpact").value.trim(),
        createdAt: item.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      if (!updated.title) { toast("Ação precisa de descrição."); return false; }
      if (scope === "session") {
        if (isEdit) state.active.actions[index] = updated;
        else state.active.actions.push(updated);
        saveState();
        renderSessionActions();
      } else {
        if (isEdit) state.actions[index] = updated;
        else state.actions.unshift(updated);
        saveState();
        renderActions();
        renderToday();
      }
      toast(isEdit ? "Ação atualizada." : "Ação criada.");
      return true;
    });

    const cpSelect = $("#modalActionCheckpoint");
    const areaSelect = $("#modalActionArea");
    const sourceTypeSelect = $("#modalActionSourceType");
    if (cpSelect) {
      cpSelect.addEventListener("change", () => {
        const cpId = cpSelect.value;
        const cp = cpId ? checkpointById(cpId) : null;
        if (cp && sourceTypeSelect) sourceTypeSelect.value = cp.type === "meeting" ? "Reunião" : "Checkpoint";
        if (areaSelect) areaSelect.value = inferAreaFromCheckpoint(cpId, cp?.title || "");
      });
    }
  }

  function actionHtml(action, index = null, scope = "global") {
    const a = normalizeAction(action);
    const overdue = isOverdue(a);
    const critical = a.priority === "Crítica";
    const areaLabel = a.area ? areaNameById(a.area) : "Sem área";
    const checkpointLabel = a.checkpointId ? checkpointTitle(a.checkpointId) : (a.source || "Manual");
    return `<div class="action-card ${overdue ? "overdue" : ""} ${critical ? "critical" : ""}" data-action-index="${index}" data-action-id="${escapeHtml(a.id || "")}" data-action-scope="${scope}">
      <div class="action-top">
        <div>
          <div class="action-title">${escapeHtml(a.title || "Ação sem descrição")}</div>
          <div class="action-meta">
            <span>Dono: ${escapeHtml(a.owner || "SEM DONO")}</span>
            <span>Prazo: ${formatDate(a.due)}</span>
            <span>${escapeHtml(a.status || "Aberta")}</span>
            <span>${escapeHtml(a.priority || "Normal")}</span>
            <span>${escapeHtml(a.sourceType || "Manual")}</span>
            <span>${escapeHtml(checkpointLabel)}</span>
            <span>${escapeHtml(areaLabel)}</span>
            ${a.impactType ? `<span>Impacto: ${escapeHtml(a.impactType)}</span>` : ""}
          </div>
        </div>
        <span class="pill ${overdue ? "status-Vermelho" : ""}">${overdue ? "Atrasada" : escapeHtml(a.source || "Manual")}</span>
      </div>
      <p class="muted">${escapeHtml(a.impact || "Sem impacto registado")}</p>
      <div class="action-foot muted">Criada: ${a.createdAt ? escapeHtml(new Date(a.createdAt).toLocaleDateString("pt-PT")) : "—"}${a.updatedAt ? ` · Atualizada: ${escapeHtml(new Date(a.updatedAt).toLocaleDateString("pt-PT"))}` : ""}</div>
      <div class="button-row">
        <button class="ghost edit-action">Editar</button>
        <button class="secondary close-action">Fechar</button>
        <button class="danger-outline delete-action">Eliminar</button>
      </div>
    </div>`;
  }

  function bindActionCardEvents(root = document) {
    $$(".edit-action", root).forEach((btn) => btn.addEventListener("click", () => {
      const card = btn.closest(".action-card");
      const index = Number(card.dataset.actionIndex);
      const scope = card.dataset.actionScope;
      const actionId = card.dataset.actionId;
      const action = scope === "session" ? state.active.actions[index] : state.actions.find((a) => a.id === actionId) || filteredActions()[index] || state.actions[index];
      const realIndex = scope === "session" ? index : state.actions.findIndex((a) => a.id === action?.id);
      showActionEditor(scope, action, realIndex);
    }));
    $$(".close-action", root).forEach((btn) => btn.addEventListener("click", () => {
      const card = btn.closest(".action-card");
      const index = Number(card.dataset.actionIndex);
      const scope = card.dataset.actionScope;
      const actionId = card.dataset.actionId;
      if (scope === "session") state.active.actions[index].status = "Fechada";
      else {
        const action = state.actions.find((a) => a.id === actionId) || filteredActions()[index] || state.actions[index];
        const realIndex = state.actions.findIndex((a) => a.id === action?.id);
        if (realIndex >= 0) { state.actions[realIndex].status = "Fechada"; state.actions[realIndex].updatedAt = new Date().toISOString(); }
      }
      saveState(); if (state.active) renderSessionActions(); renderActions(); renderToday(); toast("Ação fechada.");
    }));
    $$(".delete-action", root).forEach((btn) => btn.addEventListener("click", () => {
      const card = btn.closest(".action-card");
      const index = Number(card.dataset.actionIndex);
      const scope = card.dataset.actionScope;
      const actionId = card.dataset.actionId;
      if (!confirm("Eliminar esta ação?")) return;
      if (scope === "session") state.active.actions.splice(index, 1);
      else {
        const action = state.actions.find((a) => a.id === actionId) || filteredActions()[index] || state.actions[index];
        state.actions = state.actions.filter((a) => a.id !== action?.id);
      }
      saveState(); if (state.active) renderSessionActions(); renderActions(); renderToday();
    }));
  }

  function renderCultureChecklist() {
    const container = $("#cultureList");
    container.innerHTML = CONFIG.culturalSignals.map((signal) => {
      const item = state.active.culture[signal.id] || { checked: false, notes: "" };
      return `<div class="culture-item ${signal.type}">
        <label><input type="checkbox" class="culture-check" data-id="${signal.id}" ${item.checked ? "checked" : ""}/> <strong>${escapeHtml(signal.label)}</strong></label>
        <p class="muted">${escapeHtml(signal.prompt)}</p>
        <input class="culture-notes" data-id="${signal.id}" value="${escapeHtml(item.notes || "")}" placeholder="Observação" />
      </div>`;
    }).join("");
    $$(".culture-check", container).forEach((el) => el.addEventListener("change", updateCulture));
    $$(".culture-notes", container).forEach((el) => el.addEventListener("input", updateCulture));
  }

  function updateCulture(e) {
    const id = e.target.dataset.id;
    const check = $(`.culture-check[data-id="${id}"]`).checked;
    const notes = $(`.culture-notes[data-id="${id}"]`).value.trim();
    state.active.culture[id] = { checked: check, notes };
    saveState();
  }

  function validateActive() {
    collectActiveFromDOM();
    const s = state.active;
    const errors = [];
    const c = CONFIG.validationMessages;
    if (!s.close.decision) errors.push(c.noDecision);
    if (!s.close.owner) errors.push("Fecho obrigatório: falta dono nominal.");
    if (!s.close.due) errors.push(c.actionNoDue);
    if (!s.close.metric) errors.push(c.noClosureMetric);
    if (!s.close.nextReview) errors.push(c.noNextReview);

    s.kpis.forEach((k, idx) => {
      if ((k.status === "Vermelho") && (!k.action || !k.owner || !k.due)) {
        errors.push(`KPI ${idx + 1} (${k.name || "sem nome"}): ${c.redKpiNoPlan}`);
      }
    });
    s.actions.forEach((a, idx) => {
      if (a.status !== "Fechada") {
        if (!a.title) errors.push(`Ação ${idx + 1}: falta descrição.`);
        if (!a.owner) errors.push(`Ação ${idx + 1}: ${c.actionNoOwner}`);
        if (!a.due) errors.push(`Ação ${idx + 1}: ${c.actionNoDue}`);
      }
    });
    if (s.close.audience && s.close.audience !== "Nenhuma" && !s.close.decision) errors.push(c.escalationNoRecommendation);
    return errors;
  }

  function validateAndShow() {
    const errors = validateActive();
    const box = $("#validationBox");
    if (!errors.length) {
      box.classList.remove("hidden");
      box.style.background = "var(--success-bg)";
      box.style.color = "var(--success)";
      box.innerHTML = "Fecho validado. Podes gerar ata e relatório.";
      toast("Fecho validado.");
      return true;
    }
    box.classList.remove("hidden");
    box.style.background = "var(--red-bg)";
    box.style.color = "var(--red)";
    box.innerHTML = `<strong>Bloqueios de fecho:</strong><ul>${errors.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`;
    toast("Existem bloqueios de fecho.");
    return false;
  }

  function closeCheckpoint() {
    if (!state.active) return;
    if (!validateAndShow()) return;
    collectActiveFromDOM();
    const session = JSON.parse(JSON.stringify(state.active));
    session.closedAt = new Date().toISOString();
    session.finished = true;

    const minutes = generateMinutes(session);
    const executive = generateExecutiveReport(session);
    const followup = generateFollowup(session);
    const report = {
      id: uid("report"),
      checkpointId: session.checkpointId,
      title: session.title,
      date: session.date,
      status: session.status,
      minutes,
      executive,
      followup,
      session
    };
    state.reports.unshift(report);
    session.actions.forEach((action) => state.actions.unshift(normalizeAction({
      ...action,
      source: session.title,
      sourceType: checkpointById(session.checkpointId).type === "meeting" ? "Reunião" : (action.sourceType || "Checkpoint"),
      checkpointId: session.checkpointId,
      area: action.area || inferAreaFromCheckpoint(session.checkpointId, session.title),
      checkpointReportId: report.id,
      updatedAt: new Date().toISOString()
    })));
    state.active = null;
    selectedReportId = report.id;
    saveState();
    renderAll();
    openTab("reports");
    toast("Checkpoint fechado. Ata e relatório gerados.");
  }

  function discardDraft() {
    if (!state.active) return;
    if (!confirm("Descartar o checkpoint atual?")) return;
    state.active = null;
    saveState();
    renderCheckpoint();
    toast("Rascunho descartado.");
  }

  function generateMinutes(session) {
    const cp = checkpointById(session.checkpointId);
    const kpis = session.kpis.filter((k) => k.name || k.value || k.deviation || k.action);
    const topics = session.topics.filter((t) => t.notes || t.status !== "Aberto");
    const answers = session.answers.filter((a) => a.fact || a.impact || a.proposal || a.owner || a.due);
    const culture = CONFIG.culturalSignals
      .map((signal) => ({ signal, item: session.culture[signal.id] }))
      .filter((x) => x.item?.checked || x.item?.notes);

    return `# ATA LÁZARO — ${session.title}

**Data:** ${formatDate(session.date)}  
**Hora:** ${session.time || ""}  
**Estado geral:** ${session.status}  
**Participantes:** ${session.participants || "Não registado"}  
**Objetivo:** ${cp.objective}

## 1. Contexto objetivo
${session.context || "Não registado."}

## 2. Números / KPIs
${kpis.length ? kpis.map((k) => `- **${k.name || "KPI"}:** ${k.value || "sem valor"} | Estado: ${k.status} | Desvio: ${k.deviation || "n/a"} | Ação: ${k.action || "n/a"} | Dono: ${k.owner || "n/a"} | Prazo: ${formatDate(k.due)}`).join("\n") : "- Sem KPIs registados."}

## 3. Tópicos abordados
${topics.length ? topics.map((t) => `- **${t.title}:** ${t.status}. ${t.notes || ""}`).join("\n") : "- Sem tópicos adicionais registados."}

## 4. Perguntas de comando e decisões intermédias
${answers.length ? answers.map((a) => `### ${a.question}\n- Facto: ${a.fact || "n/a"}\n- Impacto: ${a.impact || "n/a"}\n- Proposta: ${a.proposal || "n/a"}\n- Dono: ${a.owner || "n/a"}\n- Prazo: ${formatDate(a.due)}`).join("\n\n") : "Sem respostas detalhadas registadas."}

## 5. Ações abertas
${session.actions.length ? session.actions.map((a) => `- [${a.status}] ${a.title} | Dono: ${a.owner || "SEM DONO"} | Prazo: ${formatDate(a.due)} | Impacto: ${a.impact || "n/a"}`).join("\n") : "- Sem ações criadas neste checkpoint."}

## 6. Radar cultural
${culture.length ? culture.map(({ signal, item }) => `- **${signal.label}** (${signal.type === "risk" ? "risco" : "positivo"}): ${item.notes || "assinalado"}`).join("\n") : "- Sem sinais culturais registados."}

## 7. Fecho obrigatório
- **Decisão tomada:** ${session.close.decision}
- **Dono nominal:** ${session.close.owner}
- **Prazo:** ${formatDate(session.close.due)}
- **Indicador de fecho:** ${session.close.metric}
- **Próxima revisão:** ${formatDate(session.close.nextReview)}
- **Comunicação necessária:** ${session.close.audience}

## 8. Frase de liderança
> ${session.close.phrase || "Cada desvio tem dono, prazo e plano."}
`;
  }

  function generateExecutiveReport(session) {
    const kpis = session.kpis.filter((k) => k.name || k.value || k.deviation || k.action);
    const risks = [];
    session.kpis.forEach((k) => { if (k.status === "Vermelho" || k.status === "Amarelo") risks.push(`${k.name || "KPI"}: ${k.deviation || k.value || k.status}`); });
    session.actions.forEach((a) => { if (a.priority === "Crítica" || a.status === "Bloqueada" || a.status === "Escalada") risks.push(`${a.title} (${a.status})`); });
    return `# RELATÓRIO EXECUTIVO — ${session.title}

**Estado geral:** ${session.status}  
**Data:** ${formatDate(session.date)}  
**Mensagem:** ${session.close.phrase || "Nenhum tema crítico fica sem dono."}

## 1. Performance / números
${kpis.length ? kpis.slice(0, 5).map((k) => `- ${k.name || "KPI"}: ${k.value || "sem valor"} (${k.status})`).join("\n") : "- Sem KPIs registados."}

## 2. Top desvios / riscos
${risks.length ? risks.slice(0, 5).map((r) => `- ${r}`).join("\n") : "- Sem riscos críticos registados."}

## 3. Decisão tomada
${session.close.decision}

## 4. Ações críticas
${session.actions.length ? session.actions.slice(0, 5).map((a) => `- ${a.title} | Dono: ${a.owner || "SEM DONO"} | Prazo: ${formatDate(a.due)}`).join("\n") : "- Sem ações criadas."}

## 5. Pedido / comunicação
Destino: ${session.close.audience}.  
Próxima revisão: ${formatDate(session.close.nextReview)}.  
Indicador de fecho: ${session.close.metric}.
`;
  }

  function generateFollowup(session) {
    return `Assunto: Walter FMT — Follow-up — ${session.title}

Bom dia,

Conforme alinhado, ficam registados os pontos principais do checkpoint/reunião ${session.title}.

Estado geral: ${session.status}

Decisão tomada:
${session.close.decision}

Ações abertas:
${session.actions.length ? session.actions.map((a) => `- ${a.title} | Dono: ${a.owner || "SEM DONO"} | Prazo: ${formatDate(a.due)} | Impacto: ${a.impact || "n/a"}`).join("\n") : "- Sem ações criadas."}

Próxima revisão: ${formatDate(session.close.nextReview)}
Indicador de fecho: ${session.close.metric}

Regra de trabalho: cada desvio fica com ação, dono, prazo e fecho.

Cumprimentos,
Fábio`;
  }

  function getActionFilterValues() {
    const value = (id) => $(`#${id}`)?.value || "";
    return {
      search: value("actionSearch").trim().toLowerCase(),
      owner: value("actionOwnerFilter"),
      sourceType: value("actionSourceTypeFilter"),
      checkpointId: value("actionCheckpointFilter"),
      area: value("actionAreaFilter"),
      priority: value("actionPriorityFilter"),
      status: value("actionStatusFilter"),
      impactType: value("actionImpactFilter"),
      dueFrom: value("actionDueFromFilter"),
      dueTo: value("actionDueToFilter"),
      createdFrom: value("actionCreatedFromFilter"),
      createdTo: value("actionCreatedToFilter"),
      lazaro: value("actionLazaroFilter"),
      sort: value("actionSortFilter") || "dueAsc"
    };
  }

  function actionMatchesQuickFilter(a) {
    if (actionFilter === "all") return true;
    if (actionFilter === "open") return a.status !== "Fechada";
    if (actionFilter === "overdue") return isOverdue(a);
    if (actionFilter === "critical") return a.priority === "Crítica" || a.status === "Escalada" || a.status === "Bloqueada";
    if (actionFilter === "closed") return a.status === "Fechada";
    return true;
  }

  function actionMatchesAdvancedFilters(action, f) {
    const a = normalizeAction(action);
    const checkpointLabel = a.checkpointId ? checkpointTitle(a.checkpointId) : (a.source || "Manual");
    const haystack = [a.title, a.owner, a.impact, a.status, a.priority, a.source, a.sourceType, checkpointLabel, a.area ? areaNameById(a.area) : "", a.impactType]
      .join(" ").toLowerCase();
    if (f.search && !haystack.includes(f.search)) return false;
    if (f.owner && (a.owner || "") !== f.owner) return false;
    if (f.sourceType && a.sourceType !== f.sourceType) return false;
    if (f.checkpointId && a.checkpointId !== f.checkpointId) return false;
    if (f.area && a.area !== f.area) return false;
    if (f.priority && a.priority !== f.priority) return false;
    if (f.status && a.status !== f.status) return false;
    if (f.impactType && a.impactType !== f.impactType) return false;
    const due = dateOnly(a.due);
    if (f.dueFrom && (!due || due < f.dueFrom)) return false;
    if (f.dueTo && (!due || due > f.dueTo)) return false;
    const created = dateOnly(a.createdAt);
    if (f.createdFrom && (!created || created < f.createdFrom)) return false;
    if (f.createdTo && (!created || created > f.createdTo)) return false;
    if (f.lazaro === "missingOwner" && a.owner) return false;
    if (f.lazaro === "missingDue" && a.due) return false;
    if (f.lazaro === "missingOwnerOrDue" && a.owner && a.due) return false;
    if (f.lazaro === "overdue" && !isOverdue(a)) return false;
    if (f.lazaro === "redWithoutPlan" && !(a.priority === "Crítica" || a.status === "Bloqueada" || a.status === "Escalada")) return false;
    return true;
  }

  function sortActions(list, sort) {
    const farFuture = "9999-12-31";
    return [...list].sort((left, right) => {
      const a = normalizeAction(left), b = normalizeAction(right);
      if (sort === "dueDesc") return (b.due || "0000-00-00").localeCompare(a.due || "0000-00-00");
      if (sort === "criticalFirst") return priorityRank(b.priority) - priorityRank(a.priority) || (a.due || farFuture).localeCompare(b.due || farFuture);
      if (sort === "ownerAsc") return (a.owner || "zzz").localeCompare(b.owner || "zzz", "pt") || (a.due || farFuture).localeCompare(b.due || farFuture);
      if (sort === "meetingAsc") return (a.source || "zzz").localeCompare(b.source || "zzz", "pt") || (a.due || farFuture).localeCompare(b.due || farFuture);
      if (sort === "createdAsc") return (a.createdAt || "").localeCompare(b.createdAt || "");
      if (sort === "createdDesc") return (b.createdAt || "").localeCompare(a.createdAt || "");
      return (a.due || farFuture).localeCompare(b.due || farFuture) || priorityRank(b.priority) - priorityRank(a.priority);
    });
  }

  function filteredActions() {
    const f = getActionFilterValues();
    const normalized = state.actions.map(normalizeAction);
    return sortActions(normalized.filter((a) => actionMatchesQuickFilter(a) && actionMatchesAdvancedFilters(a, f)), f.sort);
  }

  function populateOwnerFilter() {
    const select = $("#actionOwnerFilter");
    if (!select) return;
    const current = select.value;
    const owners = [...new Set(state.actions.map((a) => (a.owner || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt"));
    select.innerHTML = `<option value="">Todos</option>${owners.map((o) => `<option value="${escapeHtml(o)}" ${current === o ? "selected" : ""}>${escapeHtml(o)}</option>`).join("")}`;
  }

  function renderActionsSummary(list) {
    const all = state.actions.map(normalizeAction);
    const open = all.filter((a) => a.status !== "Fechada");
    const overdue = list.filter(isOverdue).length;
    const critical = list.filter((a) => a.priority === "Crítica" || a.status === "Bloqueada" || a.status === "Escalada").length;
    const missingOwner = list.filter((a) => !a.owner).length;
    const missingDue = list.filter((a) => !a.due).length;
    const el = $("#actionsSummary");
    if (!el) return;
    el.innerHTML = [
      [list.length, "ações neste filtro"],
      [open.length, "abertas no total"],
      [overdue, "atrasadas filtradas"],
      [critical, "críticas/bloqueadas"],
      [missingOwner, "sem dono"],
      [missingDue, "sem prazo"]
    ].map(([value, label]) => `<div class="mini-stat"><strong>${value}</strong><span>${label}</span></div>`).join("");
  }

  function renderActions() {
    populateOwnerFilter();
    const list = filteredActions();
    renderActionsSummary(list);
    $("#actionsBoard").innerHTML = list.length ? list.map((a, i) => actionHtml(a, i, "global")).join("") : `<p class="muted">Sem ações neste filtro. Ajusta os filtros ou cria uma nova ação.</p>`;
    bindActionCardEvents($("#actionsBoard"));
  }

  function resetActionFilters() {
    ["actionSearch", "actionOwnerFilter", "actionSourceTypeFilter", "actionCheckpointFilter", "actionAreaFilter", "actionPriorityFilter", "actionStatusFilter", "actionImpactFilter", "actionDueFromFilter", "actionDueToFilter", "actionCreatedFromFilter", "actionCreatedToFilter", "actionLazaroFilter"].forEach((id) => { const el = $(`#${id}`); if (el) el.value = ""; });
    const sort = $("#actionSortFilter");
    if (sort) sort.value = "dueAsc";
    renderActions();
    toast("Filtros limpos.");
  }

  function actionsToMarkdown(list) {
    if (!list.length) return "Sem ações no filtro selecionado.";
    return `# Ações filtradas — Walter FMT\n\n${list.map((a, idx) => {
      const n = normalizeAction(a);
      return `${idx + 1}. [${n.status}] ${n.title}\n   - Dono: ${n.owner || "SEM DONO"}\n   - Prazo: ${formatDate(n.due)}\n   - Criticidade: ${n.priority}\n   - Origem: ${n.sourceType} / ${n.source || "Manual"}\n   - Área: ${n.area ? areaNameById(n.area) : "Sem área"}\n   - Impacto: ${n.impactType || "Não classificado"} — ${n.impact || "n/a"}`;
    }).join("\n")}`;
  }

  async function copyFilteredActions() {
    const text = actionsToMarkdown(filteredActions());
    await navigator.clipboard.writeText(text).catch(() => null);
    toast("Lista de ações copiada.");
  }

  function csvEscape(value) {
    return `"${String(value ?? "").replaceAll('"', '""')}"`;
  }

  function downloadFilteredActionsCsv() {
    const list = filteredActions().map(normalizeAction);
    const header = ["Ação", "Dono", "Prazo", "Estado", "Criticidade", "Origem", "Reunião/Checkpoint", "Área", "Impacto", "Detalhe impacto", "Criada", "Atualizada"];
    const rows = list.map((a) => [a.title, a.owner || "SEM DONO", formatDate(a.due), a.status, a.priority, a.sourceType, a.source, a.area ? areaNameById(a.area) : "", a.impactType, a.impact, dateOnly(a.createdAt), dateOnly(a.updatedAt)]);
    const csv = [header, ...rows].map((r) => r.map(csvEscape).join(";")).join("\n");
    downloadText(`fmt-acoes-filtradas-${todayISO()}.csv`, csv);
  }

  function renderRadar() {
    const counts = {};
    CONFIG.culturalSignals.forEach((s) => { counts[s.id] = 0; });
    state.reports.forEach((report) => {
      const culture = report.session?.culture || {};
      Object.entries(culture).forEach(([id, item]) => { if (item.checked || item.notes) counts[id] = (counts[id] || 0) + 1; });
    });
    $("#radarStats").innerHTML = CONFIG.culturalSignals.map((signal) => `
      <div class="radar-card ${signal.type}">
        <strong>${counts[signal.id] || 0}</strong>
        <div>${escapeHtml(signal.label)}</div>
        <p class="muted">${escapeHtml(signal.prompt)}</p>
      </div>`).join("");
  }

  function generateCultureReport() {
    const riskSignals = [];
    const positiveSignals = [];
    state.reports.slice(0, 20).forEach((report) => {
      CONFIG.culturalSignals.forEach((signal) => {
        const item = report.session?.culture?.[signal.id];
        if (item?.checked || item?.notes) {
          const line = `${report.title} (${formatDate(report.date)}): ${signal.label}${item.notes ? ` — ${item.notes}` : ""}`;
          if (signal.type === "risk") riskSignals.push(line);
          else positiveSignals.push(line);
        }
      });
    });
    const text = `# SÍNTESE CULTURAL WALTER FMT

## Sinais positivos a multiplicar
${positiveSignals.length ? positiveSignals.map((x) => `- ${x}`).join("\n") : "- Sem sinais positivos registados."}

## Riscos culturais a corrigir
${riskSignals.length ? riskSignals.map((x) => `- ${x}`).join("\n") : "- Sem riscos culturais registados."}

## Mensagem de liderança
O que toleramos vira norma. O que cobramos com justiça vira cultura.`;
    const box = $("#cultureReport");
    box.textContent = text;
    box.classList.remove("hidden");
  }

  function renderReports() {
    const list = state.reports;
    if (!selectedReportId && list[0]) selectedReportId = list[0].id;
    $("#reportsList").innerHTML = list.length ? list.map((r) => `
      <button class="report-row ${r.id === selectedReportId ? "active" : ""}" data-report-id="${r.id}">
        <strong>${escapeHtml(r.title)}</strong>
        <span>${formatDate(r.date)} · ${escapeHtml(r.status)}</span>
      </button>`).join("") : `<p class="muted">Ainda não há reports. Fecha um checkpoint para gerar ata.</p>`;
    $$(".report-row", $("#reportsList")).forEach((btn) => btn.addEventListener("click", () => { selectedReportId = btn.dataset.reportId; renderReports(); }));
    const report = state.reports.find((r) => r.id === selectedReportId);
    $("#reportOutput").textContent = report ? `${report.minutes}\n\n---\n\n${report.executive}\n\n---\n\n${report.followup}` : "Seleciona uma ata/report.";
  }

  function selectedReportText() {
    const report = state.reports.find((r) => r.id === selectedReportId);
    if (!report) return "";
    return `${report.minutes}\n\n---\n\n${report.executive}\n\n---\n\n${report.followup}`;
  }

  async function copySelectedReport() {
    const text = selectedReportText();
    if (!text) return toast("Sem report selecionado.");
    await navigator.clipboard.writeText(text);
    toast("Report copiado.");
  }

  async function shareSelectedReport() {
    const text = selectedReportText();
    if (!text) return toast("Sem report selecionado.");
    if (navigator.share) {
      try { await navigator.share({ title: "FMT Command Cockpit Report", text }); }
      catch (err) { console.warn(err); }
    } else {
      await navigator.clipboard.writeText(text);
      toast("Partilha não disponível. Copiei o report.");
    }
  }

  function downloadSelectedReport() {
    const text = selectedReportText();
    if (!text) return toast("Sem report selecionado.");
    downloadText(`fmt-report-${todayISO()}.md`, text);
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }


  function initFirebaseSync() {
    if (!window.firebase || !window.FMT_FIREBASE_CONFIG) {
      syncState.status = "Local — Firebase não carregado";
      renderSyncPanel();
      return;
    }
    try {
      if (!firebase.apps.length) firebase.initializeApp(window.FMT_FIREBASE_CONFIG);
      syncState.auth = firebase.auth();
      syncState.db = firebase.firestore();
      syncState.ready = true;
      syncState.status = "Firebase pronto — inicia sessão";
      syncState.auth.onAuthStateChanged(async (user) => {
        syncState.user = user || null;
        if (unsubscribeCloud) { unsubscribeCloud(); unsubscribeCloud = null; }
        if (user) {
          syncState.enabled = true;
          syncState.status = `Ligado: ${user.email || user.uid}`;
          await pullStateFromCloud(true, { silent: true });
          startCloudListener();
        } else {
          syncState.enabled = false;
          syncState.status = "Local — sem sessão Firebase";
        }
        renderSyncPanel();
      });
    } catch (error) {
      console.error(error);
      syncState.status = `Erro Firebase: ${error.message}`;
      renderSyncPanel();
    }
  }

  function cloudDocRef() {
    if (!syncState.user || !syncState.db) return null;
    return syncState.db.collection("users").doc(syncState.user.uid).collection("cockpit").doc("main");
  }

  function stateForCloud() {
    return JSON.parse(JSON.stringify({ ...state, active: state.active || null }));
  }

  function mergeStates(localState, remoteState) {
    const base = { ...defaultState(), ...(remoteState || {}), ...(localState || {}) };
    const mergeById = (a = [], b = []) => {
      const map = new Map();
      [...a, ...b].forEach((item) => {
        if (!item || !item.id) return;
        const existing = map.get(item.id);
        if (!existing) map.set(item.id, item);
        else {
          const exDate = existing.updatedAt || existing.date || existing.lastOpened || "";
          const itemDate = item.updatedAt || item.date || item.lastOpened || "";
          map.set(item.id, itemDate >= exDate ? item : existing);
        }
      });
      return Array.from(map.values());
    };
    const mergeTopics = (a = {}, b = {}) => {
      const out = { ...a };
      Object.entries(b || {}).forEach(([key, topics]) => {
        out[key] = Array.from(new Set([...(out[key] || []), ...(topics || [])]));
      });
      return out;
    };
    return {
      ...base,
      actions: mergeById(remoteState?.actions || [], localState?.actions || []),
      reports: mergeById(remoteState?.reports || [], localState?.reports || []),
      customTopics: mergeTopics(remoteState?.customTopics || {}, localState?.customTopics || {}),
      active: localState?.active || remoteState?.active || null,
      lastOpened: [localState?.lastOpened, remoteState?.lastOpened, new Date().toISOString()].filter(Boolean).sort().at(-1)
    };
  }

  function scheduleCloudSave() {
    if (!syncState.enabled || !syncState.user || !syncState.ready) return;
    clearTimeout(pendingCloudTimer);
    pendingCloudTimer = setTimeout(() => pushStateToCloud(false), 900);
  }

  async function pushStateToCloud(forceToast = false) {
    const ref = cloudDocRef();
    if (!ref) {
      if (forceToast) toast("Inicia sessão Firebase primeiro.");
      return;
    }
    try {
      const now = new Date().toISOString();
      await ref.set({
        state: stateForCloud(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedAtIso: now,
        appVersion: "2.0-firebase-sync"
      }, { merge: true });
      syncState.lastCloudSave = now;
      syncState.status = "Sincronizado";
      renderSyncPanel();
      if (forceToast) toast("Dados enviados para Firebase.");
    } catch (error) {
      console.error(error);
      syncState.status = `Erro ao guardar: ${error.message}`;
      renderSyncPanel();
      if (forceToast) toast("Erro ao guardar no Firebase.");
    }
  }

  async function pullStateFromCloud(merge = true, options = {}) {
    const ref = cloudDocRef();
    if (!ref) {
      if (!options.silent) toast("Inicia sessão Firebase primeiro.");
      return;
    }
    try {
      const snap = await ref.get();
      if (!snap.exists) {
        await pushStateToCloud(false);
        if (!options.silent) toast("Firebase inicializado com os dados locais.");
        return;
      }
      const remoteState = snap.data().state || defaultState();
      applyingRemoteState = true;
      state = merge ? mergeStates(state, remoteState) : { ...defaultState(), ...remoteState };
      saveState({ localOnly: true });
      applyingRemoteState = false;
      syncState.lastCloudLoad = new Date().toISOString();
      renderAll();
      renderSyncPanel();
      if (!options.silent) toast(merge ? "Dados fundidos com Firebase." : "Dados carregados do Firebase.");
      if (merge) await pushStateToCloud(false);
    } catch (error) {
      applyingRemoteState = false;
      console.error(error);
      syncState.status = `Erro ao carregar: ${error.message}`;
      renderSyncPanel();
      if (!options.silent) toast("Erro ao carregar do Firebase.");
    }
  }

  function startCloudListener() {
    const ref = cloudDocRef();
    if (!ref) return;
    unsubscribeCloud = ref.onSnapshot((snap) => {
      if (!snap.exists || applyingRemoteState) return;
      const remoteState = snap.data().state;
      if (!remoteState) return;
      const remoteOpened = remoteState.lastOpened || "";
      if (remoteOpened && remoteOpened === state.lastOpened) return;
      applyingRemoteState = true;
      state = mergeStates(state, remoteState);
      saveState({ localOnly: true });
      applyingRemoteState = false;
      syncState.lastCloudLoad = new Date().toISOString();
      renderAll();
      renderSyncPanel();
    }, (error) => {
      console.error(error);
      syncState.status = `Listener Firebase: ${error.message}`;
      renderSyncPanel();
    });
  }

  async function cloudSignIn(createAccount = false) {
    if (!syncState.ready || !syncState.auth) return toast("Firebase não está pronto.");
    const email = $("#cloudEmail")?.value.trim();
    const password = $("#cloudPassword")?.value;
    if (!email || !password) return toast("Indica email e password.");
    try {
      if (createAccount) await syncState.auth.createUserWithEmailAndPassword(email, password);
      else await syncState.auth.signInWithEmailAndPassword(email, password);
      toast(createAccount ? "Conta criada e ligada." : "Sessão iniciada.");
    } catch (error) {
      console.error(error);
      toast(firebaseErrorPt(error));
    }
  }

  async function cloudSignOut() {
    if (!syncState.auth) return;
    await syncState.auth.signOut();
    toast("Sessão Firebase terminada. A app continua local.");
  }

  function firebaseErrorPt(error) {
    const code = error?.code || "";
    if (code.includes("email-already-in-use")) return "Este email já tem conta. Usa Entrar.";
    if (code.includes("invalid-email")) return "Email inválido.";
    if (code.includes("weak-password")) return "Password fraca: usa pelo menos 6 caracteres.";
    if (code.includes("wrong-password") || code.includes("invalid-credential")) return "Email ou password inválidos.";
    if (code.includes("user-not-found")) return "Conta não encontrada. Usa Criar conta.";
    return error?.message || "Erro Firebase.";
  }

  function renderSyncPanel() {
    const status = $("#cloudStatus");
    if (!status) return;
    const signed = Boolean(syncState.user);
    status.innerHTML = signed
      ? `<span class="status-pill good">Ligado</span> ${escapeHtml(syncState.user.email || syncState.user.uid)}`
      : `<span class="status-pill warn">Local</span> ${escapeHtml(syncState.status)}`;
    const meta = $("#cloudMeta");
    if (meta) {
      meta.innerHTML = `Último envio: ${syncState.lastCloudSave ? escapeHtml(new Date(syncState.lastCloudSave).toLocaleString("pt-PT")) : "—"}<br>Última leitura: ${syncState.lastCloudLoad ? escapeHtml(new Date(syncState.lastCloudLoad).toLocaleString("pt-PT")) : "—"}`;
    }
    const loginBlock = $("#cloudLoginBlock");
    const sessionBlock = $("#cloudSessionBlock");
    if (loginBlock) loginBlock.classList.toggle("hidden", signed);
    if (sessionBlock) sessionBlock.classList.toggle("hidden", !signed);
  }

  function exportAllData() {
    downloadText(`fmt-command-cockpit-data-${todayISO()}.json`, JSON.stringify(state, null, 2));
  }

  function toggleImportData() {
    const area = $("#importDataArea");
    if (area.classList.contains("hidden")) {
      area.classList.remove("hidden");
      $("#importDataBtn").textContent = "Confirmar importação";
      toast("Cola o JSON exportado na caixa.");
    } else {
      try {
        const imported = JSON.parse(area.value);
        state = { ...defaultState(), ...imported };
        saveState();
        area.value = "";
        area.classList.add("hidden");
        $("#importDataBtn").textContent = "Importar JSON";
        renderAll();
        toast("Dados importados.");
      } catch (e) {
        toast("JSON inválido.");
      }
    }
  }

  function saveCustomTopic() {
    const cpId = $("#configCheckpointSelect").value;
    const topic = $("#configTopicInput").value.trim();
    if (!topic) return toast("Escreve um tópico.");
    state.customTopics[cpId] = state.customTopics[cpId] || [];
    state.customTopics[cpId].push(topic);
    $("#configTopicInput").value = "";
    saveState();
    renderConfig();
    toast("Tópico recorrente adicionado.");
  }

  function renderConfig() {
    renderSyncPanel();
    const container = $("#customTopicsList");
    const entries = Object.entries(state.customTopics).flatMap(([cpId, topics]) => topics.map((t, i) => ({ cpId, title: t, index: i })));
    container.innerHTML = entries.length ? entries.map((entry) => `<div class="topic-card">
      <div class="topic-head"><span><strong>${escapeHtml(checkpointById(entry.cpId).title)}</strong><br>${escapeHtml(entry.title)}</span><button class="danger-outline remove-custom-topic" data-cp-id="${entry.cpId}" data-index="${entry.index}">Remover</button></div>
    </div>`).join("") : `<p class="muted">Sem tópicos recorrentes adicionados.</p>`;
    $$(".remove-custom-topic", container).forEach((btn) => btn.addEventListener("click", () => {
      state.customTopics[btn.dataset.cpId].splice(Number(btn.dataset.index), 1);
      saveState(); renderConfig();
    }));
  }

  function clearLocalData() {
    if (!confirm("Limpar todos os dados locais? Exporta antes se quiseres manter histórico. Se estiveres ligado ao Firebase, esta limpeza também será sincronizada.")) return;
    state = defaultState();
    saveState();
    renderAll();
    toast("Dados limpos.");
  }

  function showModal(title, bodyHtml, onOk = null) {
    const modal = $("#modal");
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = bodyHtml;
    const ok = $("#modalOkBtn");
    const cancel = $("#modalCancelBtn");
    ok.onclick = () => {
      if (onOk) {
        const shouldClose = onOk();
        if (shouldClose === false) return;
      }
      modal.close();
    };
    cancel.onclick = () => modal.close();
    modal.showModal();
  }

  init();
})();
