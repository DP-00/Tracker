import { getCodeFromUrl, hasRedirectedFromAuth, doAuth, fetchFile, saveFileToDropbox } from "./dropbox.js";
import { initActionPlan } from "./action-plan.js";

const USE_LOCAL_DATA = true; // true loads from ./data; false uses Dropbox
// const REDIRECT_URI = `${window.location.origin}/Tracker/`; //"http://localhost:8000/";
const REDIRECT_URI = "http://localhost:8000/"; //"http://localhost:8000/";
const CLIENT_ID = "7ctgzhwolmiq6kc"; // <-- your client id
const dbxAuth = USE_LOCAL_DATA ? null : new Dropbox.DropboxAuth({ clientId: CLIENT_ID });
const dbx = USE_LOCAL_DATA ? null : new Dropbox.Dropbox({ auth: dbxAuth });
const WEEKLY_PLAN_FIELDS = [
  { key: "mti", label: "MTI" },
  { key: "food", label: "FD" },
  { key: "mtii", label: "MTII" },
  { key: "evening", label: "ET", options: "weeklyTasks" },
];
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHLY_PLAN_WEEKS = ["W1", "W2", "W3", "W4", "W5"];
const DAILY_QUEST_ORDER = ["morning", "mainTasksI", "lunchBreak", "mainTasksII", "cleanup", "evening"];
const TODAY_PLAN_GROUPS = ["mainTasksI", "mainTasksII", "evening"];
const TODAY_PLAN_ADD_GROUPS = ["mainTasksI", "mainTasksII"];
const TODAY_EXTRA_PLAN_FIELDS = { mainTasksI: "mtiExtras", mainTasksII: "mtiiExtras" };
const WEEKLY_TASK_STATS = [
  { icon: "🌐", stat: "ifWt_passiveFun" },
  { icon: "🔠", stat: "ifWt_german" },
  { icon: "🤝", stat: "ifwt_volo" },
  { icon: "💭", stat: "ifWt_psychology" },
  { icon: "🏐", stat: "ifWt_sport" },
  { icon: "🎮", stat: "ifWt_activeFun" },
  { icon: "🎯", stat: "ifWt_monthlyGoals" },
];
let appData = null;
let dailyPlanTarget = "today";
let rewardLockedUntil = 0;
let randomTools = [];
let rewardCloseHandler = null;
let saveToastTimer;

async function readDataFile(file) {
  if (!USE_LOCAL_DATA) return fetchFile(dbx, file);
  const savedData = localStorage.getItem(`tracker-local-${file}`);
  if (savedData) return savedData;

  const fileUrl = new URL(`data/${file}`, import.meta.url);
  const response = await fetch(fileUrl);
  if (!response.ok) throw new Error(`Unable to load local data file "${file}": ${response.status}`);
  return response.text();
}

async function saveDataFile(file, content) {
  if (!USE_LOCAL_DATA) return saveFileToDropbox(dbx, file, content);
  localStorage.setItem(`tracker-local-${file}`, content);
}

async function mergePlanDefaults() {
  const fileUrl = new URL("data/data.json", import.meta.url);
  const response = await fetch(fileUrl);
  if (!response.ok) throw new Error(`Unable to load plan defaults: ${response.status}`);
  const template = JSON.parse(await response.text()).plan;
  appData.plan ||= {};
  const plan = appData.plan;
  const oldSettings = plan.settings || {};
  plan.weeklyTasks ||= oldSettings.weeklyTasks || [];
  plan.yearlyTasks ||= oldSettings.yearlyTasks || oldSettings.projectOptions || [];
  plan.project ??= plan.selectedProject;
  plan.activityMinutesTarget ??= oldSettings.activityMinutesTarget;
  delete plan.settings;
  delete plan.selectedProject;

  for (const [key, value] of Object.entries(template)) {
    if (["weeklyPlan", "monthlyAssignments", "monthlyTasks", "weeklyAssignments", "settings"].includes(key)) continue;
    if (plan[key] === undefined || (Array.isArray(value) && !plan[key].length)) plan[key] = value;
  }
  if (!plan.monthlyPlan || typeof plan.monthlyPlan !== "object" || Array.isArray(plan.monthlyPlan)) {
    plan.monthlyPlan = {};
  }
  for (const week of MONTHLY_PLAN_WEEKS) {
    if (typeof plan.monthlyPlan[week] !== "string") {
      plan.monthlyPlan[week] = template.monthlyPlan?.[week] || "";
    }
  }
  plan.weeklyPlan ||= {};
  for (const day of WEEKDAYS) {
    if (plan.weeklyPlan[day] === undefined) plan.weeklyPlan[day] = template.weeklyPlan?.[day] || {};
  }
  plan.dailyQuestGroups ||= {};
  for (const [groupId, templateGroup] of Object.entries(template.dailyQuestGroups || {})) {
    plan.dailyQuestGroups[groupId] ||= templateGroup;
    if (templateGroup.planEditor) {
      plan.dailyQuestGroups[groupId].planEditor ||= {};
      for (const [key, value] of Object.entries(templateGroup.planEditor)) {
        if (plan.dailyQuestGroups[groupId].planEditor[key] === undefined) {
          plan.dailyQuestGroups[groupId].planEditor[key] = value;
        }
      }
    }
    if (plan.dailyQuestGroups[groupId].collapsedByDefault === undefined && templateGroup.collapsedByDefault !== undefined) {
      plan.dailyQuestGroups[groupId].collapsedByDefault = templateGroup.collapsedByDefault;
    }
  }
}

async function listDataFolder(path) {
  if (!USE_LOCAL_DATA) {
    return (await dbx.filesListFolder({ path: `/${path}` })).result.entries;
  }

  const folderUrl = new URL(`data/${path}/`, import.meta.url);
  const response = await fetch(folderUrl);
  if (!response.ok) throw new Error(`Unable to list local data folder "${path}": ${response.status}`);

  const document = new DOMParser().parseFromString(await response.text(), "text/html");
  return Array.from(document.querySelectorAll("a[href]"))
    .map((link) => new URL(link.getAttribute("href"), folderUrl))
    .filter((url) => url.origin === folderUrl.origin && url.pathname.startsWith(folderUrl.pathname) && !url.pathname.endsWith("/"))
    .map((url) => {
      const name = decodeURIComponent(url.pathname.slice(folderUrl.pathname.length));
      return { ".tag": "file", name, path_display: `/${path}/${name}` };
    });
}

async function getDataFileUrl(path) {
  if (USE_LOCAL_DATA) return new URL(`data/${path.replace(/^\/+/, "")}`, import.meta.url).href;
  const response = await dbx.filesGetTemporaryLink({ path: `/${path.replace(/^\/+/, "")}` });
  return response.result.link;
}

function trackerDate(now = new Date()) {
  const d = new Date(now);
  d.setHours(d.getHours() - 3);
  return d;
}

function getWeekStart(dateString) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function getWeekdayForDate(dateString) {
  return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" })
    .format(new Date(`${dateString}T00:00:00Z`));
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isValidDateKey(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const today = trackerDate().toISOString().split("T")[0];
const dayOfWeek = getWeekdayForDate(today);
const dayOfMonth = trackerDate().getDate();
const dayOfYear = Math.floor((trackerDate() - new Date(trackerDate().getFullYear(), 0, 0)) / (1000 * 60 * 60 * 24));
const month = trackerDate().toLocaleString("default", { month: "short" });

function ensureWeeklyPlan() {
  const plan = (appData.plan ||= {});
  const currentWeeklyPlan = plan.weeklyPlan || {};
  const datePlans = Object.fromEntries(Object.entries(currentWeeklyPlan)
    .filter(([key]) => /^\d{4}-\d{2}-\d{2}$/.test(key)));
  const tomorrowDate = addDays(today, 1);
  const legacyTomorrowPlan = currentWeeklyPlan[tomorrowDate];
  if (legacyTomorrowPlan) {
    const tomorrowPlan = plan.tomorrow?.date === tomorrowDate
      ? plan.tomorrow
      : { date: tomorrowDate };
    for (const extraField of Object.values(TODAY_EXTRA_PLAN_FIELDS)) {
      if (tomorrowPlan[extraField] === undefined && Array.isArray(legacyTomorrowPlan[extraField])) {
        tomorrowPlan[extraField] = legacyTomorrowPlan[extraField];
      }
    }
    plan.tomorrow = tomorrowPlan;
    delete datePlans[tomorrowDate];
  }
  const legacyMonth = new Intl.DateTimeFormat("en-US", { month: "long" }).format(trackerDate());
  const fallbackMainTask = plan.monthlyTasks?.[legacyMonth]?.[0] || "";
  const legacyMainAssignments = plan.monthlyAssignments || {};
  const legacyEveningAssignments = plan.weeklyAssignments || {};

  plan.weeklyPlan = {
    ...Object.fromEntries(WEEKDAYS.map((day) => {
      const existing = currentWeeklyPlan[day] || {};
      const defaults = {};
      for (const config of Object.values(plan.dailyQuestGroups || {})) {
        const editor = config.planEditor;
        if (!editor?.weeklyField) continue;
        if (editor.weeklyTaskId !== undefined) {
          defaults[editor.weeklyField] = config.tasks?.find((task) => task.id === editor.weeklyTaskId)?.text || "";
        } else if (editor.legacySource === "monthlyAssignments") {
          defaults[editor.weeklyField] = legacyMainAssignments[day] || fallbackMainTask;
        } else if (editor.legacySource === "weeklyAssignments") {
          defaults[editor.weeklyField] = legacyEveningAssignments[day] || "";
        }
      }

      const dayPlan = {};
      for (const field of WEEKLY_PLAN_FIELDS) {
        const currentValue = existing[field.key];
        dayPlan[field.key] = typeof currentValue === "string" ? currentValue : defaults[field.key] || "";
      }
      return [day, dayPlan];
    })),
    ...datePlans,
  };
  plan.weeklyTasks = [...new Set([
    ...(plan.weeklyTasks || []),
    ...Object.values(currentWeeklyPlan).map((dayPlan) => dayPlan?.evening),
    ...Object.values(legacyEveningAssignments),
  ])].filter((task) => typeof task === "string" && task);
  if (!plan.yearlyTasks.includes(plan.project)) plan.project = plan.yearlyTasks[0] || "";

  delete plan.monthlyAssignments;
  delete plan.monthlyTasks;
  delete plan.weeklyAssignments;
}

function getDailyQuestTasks(groupId, dateString = today, todayData = appData.today) {
  const config = appData.plan?.dailyQuestGroups?.[groupId];
  const tasks = config?.tasks || [{
    id: "primary",
    text: todayData?.dailyQuests?.[groupId]?.task || "",
    time: config?.time,
  }];
  const weekday = getWeekdayForDate(dateString);

  const scheduledTasks = tasks.filter((task) => {
    const days = Array.isArray(task.days) ? task.days : task.days ? [task.days] : [];
    return !days.length || days.includes(weekday);
  });
  const allTasks = [...scheduledTasks, ...(todayData?.dailyQuests?.[groupId]?.extraTasks || [])];
  const nonEmptyTasks = allTasks.filter((task) => String(task.text || "").trim());
  const taskOrder = todayData?.dailyQuests?.[groupId]?.taskOrder;
  if (!Array.isArray(taskOrder)) return nonEmptyTasks;

  const orderIndex = new Map(taskOrder.map((id, index) => [String(id), index]));
  return nonEmptyTasks
    .map((task, index) => ({ task, index }))
    .sort((a, b) => (orderIndex.get(String(a.task.id)) ?? Infinity) - (orderIndex.get(String(b.task.id)) ?? Infinity) || a.index - b.index)
    .map(({ task }) => task);
}

function getPlanEditorTasks(groupId) {
  if (dailyPlanTarget !== "tomorrow") return getDailyQuestTasks(groupId);

  const date = addDays(today, 1);
  const weekday = getWeekdayForDate(date);
  const savedPlan = getSavedTomorrowPlan(date);
  const tomorrowPlan = { ...(appData.plan.weeklyPlan[weekday] || {}), ...(savedPlan || {}) };
  const tomorrowData = { dailyQuests: {} };

  for (const id of TODAY_PLAN_GROUPS) {
    const config = appData.plan.dailyQuestGroups[id];
    const editor = config.planEditor;
    const extraField = TODAY_EXTRA_PLAN_FIELDS[id];
    tomorrowData.dailyQuests[id] = {
      task: tomorrowPlan[editor.weeklyField] || "",
      done: false,
      completed: {},
      extraTasks: extraField && Array.isArray(tomorrowPlan[extraField])
        ? tomorrowPlan[extraField]
          .filter((text) => typeof text === "string" && text.trim())
          .map((text, index) => ({ id: `tomorrow-${id}-${index}`, text, time: 0 }))
        : [],
    };
  }

  return getDailyQuestTasks(groupId, date, tomorrowData);
}

function getSavedTomorrowPlan(date) {
  return appData.plan.tomorrow?.date === date ? appData.plan.tomorrow : null;
}

function isDailyQuestTaskComplete(groupState, task) {
  return task.id === "primary" ? groupState?.done === true : groupState?.completed?.[task.id] === true;
}

function isRoutineComplete(todayData, dateString = today) {
  return DAILY_QUEST_ORDER.every((groupId) => {
    const tasks = getDailyQuestTasks(groupId, dateString, todayData);
    return tasks.length > 0 && tasks.every((task) => isDailyQuestTaskComplete(todayData?.dailyQuests?.[groupId], task));
  });
}

function areLimitsComplete(limits) {
  return ["net", "bed", "snacks"].every((limit) => limits?.[limit] === true);
}

function areDailyGoalsComplete(todayData) {
  return isRoutineComplete(todayData) && todayData.ifCheckIn && areLimitsComplete(todayData.limits) && todayData.ifFoodPlan && todayData.ifWater && appData.weekly.activityMinutes > appData.plan.activityMinutesTarget;
}

/* =========================
   INIT APP
========================= */

window.onload = async function () {
  let el = document.getElementById("progress-header");
  el.style.cssText += ";filter:drop-shadow(0 0 10px #fff)";
  setTimeout(() => (el.style.filter = ""), 1000);

  try {
    if (!USE_LOCAL_DATA) {
      if (!hasRedirectedFromAuth()) {
        await doAuth(dbxAuth, REDIRECT_URI);
        return;
      }

      dbxAuth.setCodeVerifier(window.sessionStorage.getItem("codeVerifier"));
      const tokenResponse = await dbxAuth.getAccessTokenFromCode(REDIRECT_URI, getCodeFromUrl());
      dbxAuth.setAccessToken(tokenResponse.result.access_token);
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    await loadData();
    await loadApp();
    initTabs("action-plan");
    initTabs("stats");
    initTabs("weeklyPlan");
  } catch (error) {
    console.error("App initialization error:", error);
  }
};

async function loadData() {
  appData = JSON.parse(await readDataFile("data.json"));
  await mergePlanDefaults();
  const savedLocalProject = USE_LOCAL_DATA ? localStorage.getItem("tracker-selected-project") : null;
  if (appData.plan.yearlyTasks.includes(savedLocalProject)) {
    appData.plan.project = savedLocalProject;
  }

  if (!isValidDateKey(appData.lastUpdated)) {
    throw new Error(`Invalid lastUpdated date: ${appData.lastUpdated}`);
  }
  if (appData.lastUpdated > today) {
    throw new Error(`lastUpdated date is in the future: ${appData.lastUpdated}`);
  }

  let archiveActiveDay = true;
  while (appData.lastUpdated < today) {
    const archiveDate = appData.lastUpdated;
    const nextDate = addDays(archiveDate, 1);
    await saveAndResetDay(archiveDate, nextDate, nextDate === today, archiveActiveDay);
    archiveActiveDay = false;
  }

  await initializeDailyQuests();
}

async function loadApp() {
  console.log("Loading app for date:", today);
  renderDailyQuests();
  loadCheckIn();
  renderDailyStats();
  renderRingsStats();
  renderMoodChart();
  await Promise.all([loadPlan(), loadTools()]);
  await initActionPlan(appData, getDataFileUrl);
}

async function saveChanges() {
  const orderedData = { lastUpdated: appData.lastUpdated, plan: appData.plan || {} };
  for (const [key, value] of Object.entries(appData)) {
    if (key !== "lastUpdated" && key !== "plan") orderedData[key] = value;
  }
  Object.keys(appData).forEach((key) => delete appData[key]);
  Object.assign(appData, orderedData);
  await saveDataFile("data.json", JSON.stringify(appData, null, 2));
}

function seedDailyPlanState(datedPlan, date = today) {
  const datePlan = { ...appData.plan.weeklyPlan[getWeekdayForDate(date)], ...datedPlan };
  for (const groupId of TODAY_PLAN_GROUPS) {
    const config = appData.plan.dailyQuestGroups[groupId];
    const field = config.planEditor.weeklyField;
    const extraField = TODAY_EXTRA_PLAN_FIELDS[groupId];
    const groupState = {
      task: datePlan[field] || "",
      done: false,
      completed: {},
      extraTasks: [],
    };
    if (!groupState.task && Object.prototype.hasOwnProperty.call(datedPlan, field)) {
      groupState.planTaskRemoved = true;
    }
    if (extraField && Array.isArray(datePlan[extraField])) {
      groupState.extraTasks = datePlan[extraField]
        .filter((text) => typeof text === "string" && text.trim())
        .map((text, index) => {
          const task = { id: `planned-${date}-${groupId}-${index}`, text, time: 0 };
          groupState.completed[task.id] = false;
          return task;
        });
    }
    appData.today.dailyQuests[groupId] = groupState;
  }
}

function createEmptyDailyRecord() {
  return {
    mainTasks: { mainTasksI: false, mainTasksII: false },
    moodScore: 0,
    moodNote: "",
    moodNoteO: false,
    moodNoteCH: false,
    moodNoteA: false,
    limits: { net: false, bed: false, snacks: false },
  };
}

function ensureDailyRecord(dateKey) {
  appData.daily ||= {};
  let entry = appData.daily[dateKey];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    entry = createEmptyDailyRecord();
    appData.daily[dateKey] = entry;
    return entry;
  }

  const defaults = createEmptyDailyRecord();
  for (const [key, value] of Object.entries(defaults)) {
    if (entry[key] === undefined) entry[key] = value;
  }
  entry.mainTasks = {
    ...defaults.mainTasks,
    ...(entry.mainTasks && typeof entry.mainTasks === "object" && !Array.isArray(entry.mainTasks)
      ? entry.mainTasks
      : {}),
  };
  entry.limits = {
    ...defaults.limits,
    ...(entry.limits && typeof entry.limits === "object" && !Array.isArray(entry.limits)
      ? entry.limits
      : {}),
  };
  return entry;
}

function archiveDailyRecord(dateKey, todayData, updateExisting) {
  const entry = ensureDailyRecord(dateKey);
  if (!updateExisting) return;

  entry.mainTasks.mainTasksI = todayData.dailyQuests?.mainTasksI?.done === true
    || entry.mainTasks.mainTasksI === true;
  entry.mainTasks.mainTasksII = todayData.dailyQuests?.mainTasksII?.done === true
    || entry.mainTasks.mainTasksII === true;
  if (Number(todayData.moodScore) > 0) entry.moodScore = Number(todayData.moodScore);
  if (typeof todayData.moodNote === "string" && todayData.moodNote.trim()) {
    entry.moodNote = todayData.moodNote;
  }
  entry.moodNoteO = todayData.moodNoteO === true || entry.moodNoteO === true;
  entry.moodNoteCH = todayData.moodNoteCH === true || entry.moodNoteCH === true;
  entry.moodNoteA = todayData.moodNoteA === true || entry.moodNoteA === true;
  for (const key of ["net", "bed", "snacks"]) {
    entry.limits[key] = todayData.limits?.[key] === true || entry.limits[key] === true;
  }
}

async function saveAndResetDay(archiveDate, nextDate, persist = true, archiveActiveDay = true) {
  console.log("Saving and resetting day:", archiveDate);
  const t = appData.today;
  const w = appData.weekly;
  const m = appData.monthly;
  const y = appData.yearly;
  // update yearly stats
  const routineComplete = isRoutineComplete(t, archiveDate);
  const limitsComplete = areLimitsComplete(t.limits);
  if (routineComplete && limitsComplete && t.ifActivityMinutes && t.ifCheckIn && t.ifFoodPlan && t.ifWater) y.perfectDays++;
  if (routineComplete) y.routine++;
  if (limitsComplete) y.limits++;
  if (t.ifCheckIn) y.checkIn++;
  if (t.ifFoodPlan && t.ifWater) y.foodPlan++;

  // update monthly stats
  if (routineComplete) m.routine++;
  if (limitsComplete) m.limits++;
  if (t.ifCheckIn) m.checkIn++;
  if (t.ifFoodPlan && t.ifWater) m.foodPlan++;

  if (t.dailyQuests?.evening?.done) {
    const weeklyTask = t.dailyQuests.evening.task || "";
    const stat = WEEKLY_TASK_STATS.find(({ icon }) => weeklyTask.trim().startsWith(icon));
    if (stat) w[stat.stat] = true;
  }

  archiveDailyRecord(archiveDate, t, archiveActiveDay);

  const isNewWeek = getWeekStart(archiveDate) !== getWeekStart(nextDate);

  if (isNewWeek && w.activityMinutes >= appData.plan.activityMinutesTarget) {
    m.activityMinutes++;
    y.activityMinutes++;
  }

  if (isNewWeek) {
    appData.weekly = {
      activityMinutes: 0,
      ifWt_passiveFun: false,
      ifWt_german: false,
      ifWt_sport: false,
      ifWt_psychology: false,
      ifWt_monthlyGoals: false,
      ifWt_activeFun: false,
      ifwt_volo: false,
    };
  }

  if (archiveDate.slice(0, 7) !== nextDate.slice(0, 7)) {
    appData.monthly = {
      routine: 0,
      limits: 0,
      checkIn: 0,
      foodPlan: 0,
      activityMinutes: 0,
    };
  }

  appData.today = {
    dailyQuests: {},
    limits: { net: false, bed: false, snacks: false },
    ifCheckIn: false,
    moodScore: 0,
    moodNote: "",
    moodNoteO: false,
    moodNoteCH: false,
    moodNoteA: false,
    ifFoodPlan: false,
    ifWater: false,
    ifActivityMinutes: false,
    activityMinutes: 0,
  };

  const tomorrowPlan = appData.plan?.tomorrow;
  const legacyTodayPlan = appData.plan.weeklyPlan?.[nextDate];
  const nextDayOverride = tomorrowPlan?.date === nextDate
    ? tomorrowPlan
    : legacyTodayPlan
      ? {
        mtiExtras: legacyTodayPlan.mtiExtras,
        mtiiExtras: legacyTodayPlan.mtiiExtras,
      }
      : null;
  if (nextDayOverride) seedDailyPlanState(nextDayOverride, nextDate);
  if (!tomorrowPlan?.date || tomorrowPlan.date <= nextDate) delete appData.plan.tomorrow;
  delete appData.plan.weeklyPlan[nextDate];

  appData.lastUpdated = nextDate;

  if (persist) await saveChanges();
}

// /* =========================
//    QUESTS & TASKS
// ========================= */

async function loadTask(taskType) {
  // console.log(appData.today[`${taskType}`]);
  // console.log(appData);
  // console.log(taskType, document.getElementById(`${taskType}-btn`));
  if (appData.today[`${taskType}`]) {
    const taskElement = document.getElementById(`${taskType}-task`);
    const taskText = appData.today[`${taskType}`];
    if (taskText.includes("[")) {
      renderLinkTask(taskElement, taskText);
    } else {
      taskElement.textContent = taskText;
    }
  }

  if (appData.today[`if${capitalize(taskType)}`]) {
    completeTask(taskType);
  }

  document.getElementById(`${taskType}-btn`).onclick = async () => {
    const foodWasComplete = appData.today.ifFoodPlan && appData.today.ifWater;
    completeTask(taskType);
    await saveChanges();
    if (!foodWasComplete && appData.today.ifFoodPlan && appData.today.ifWater) await generateReward("citation");
  };
}

function renderLinkTask(element, text) {
  const match = text.match(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/);
  if (!match) {
    element.textContent = text;
    return;
  }

  const beforeLink = text.slice(0, match.index);
  const afterLink = text.slice(match.index + match[0].length);
  const link = document.createElement("a");
  link.href = match[2];
  link.textContent = match[1];
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.addEventListener("click", (event) => event.stopPropagation());
  element.replaceChildren(document.createTextNode(beforeLink), link, document.createTextNode(afterLink));
}

function completeTask(taskType) {
  appData.today[`if${capitalize(taskType)}`] = true;
  document.getElementById(`${taskType}-btn`).disabled = true;
  document.getElementById(`${taskType}-btn`).style.opacity = "33%";
  document.getElementById(`${taskType}-task`).style.opacity = "33%";
  renderDailyStats();
}

async function initializeDailyQuests() {
  ensureWeeklyPlan();
  const plan = appData.plan || {};
  const state = (appData.today.dailyQuests ||= {});
  for (const date of Object.keys(plan.weeklyPlan)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date < today) delete plan.weeklyPlan[date];
  }
  if (plan.tomorrow?.date && plan.tomorrow.date < today) delete plan.tomorrow;
  const savedTomorrowPlan = plan.tomorrow?.date === today ? plan.tomorrow : null;
  const legacyDatedPlan = plan.weeklyPlan[today];
  const datedPlan = savedTomorrowPlan || legacyDatedPlan;
  const todayPlan = { ...plan.weeklyPlan[dayOfWeek], ...(datedPlan || {}) };
  const morningTasks = Array.isArray(plan.morningTasks) ? plan.morningTasks : [];

  if (!state.morning) state.morning = { task: getRandomItem(morningTasks) || "", done: false };
  if (!state.morning.task) state.morning.task = getRandomItem(morningTasks) || "";
  if (typeof state.morning.done !== "boolean") state.morning.done = false;

  for (const groupId of DAILY_QUEST_ORDER) {
    const newGroupState = !state[groupId];
    state[groupId] ||= {};
    state[groupId].completed ||= {};
    const extraPlanField = TODAY_EXTRA_PLAN_FIELDS[groupId];
    if (newGroupState && datedPlan && extraPlanField) {
      state[groupId].extraTasks = (datedPlan[extraPlanField] || [])
        .filter((text) => typeof text === "string" && text.trim())
        .map((text, index) => ({ id: `planned-${today}-${groupId}-${index}`, text, time: 0 }));
    }
    state[groupId].extraTasks ||= [];
    for (const task of plan.dailyQuestGroups[groupId]?.tasks || []) {
      if (typeof state[groupId].completed[task.id] !== "boolean") state[groupId].completed[task.id] = false;
    }
    for (const task of state[groupId].extraTasks) {
      if (typeof state[groupId].completed[task.id] !== "boolean") state[groupId].completed[task.id] = false;
    }
  }

  for (const [groupId, config] of Object.entries(plan.dailyQuestGroups)) {
    const editor = config.planEditor;
    if (!editor?.weeklyField) continue;
    if (editor.weeklyTaskId === undefined) {
      state[groupId] ||= { task: todayPlan[editor.weeklyField], done: false };
      if (!state[groupId].task && !state[groupId].planTaskRemoved) state[groupId].task = todayPlan[editor.weeklyField];
      if (typeof state[groupId].done !== "boolean") state[groupId].done = false;
      continue;
    }

    const task = config.tasks?.find((item) => item.id === editor.weeklyTaskId);
    if (task && task.text !== todayPlan[editor.weeklyField]) {
      state[groupId].completed[task.id] = false;
      task.text = todayPlan[editor.weeklyField];
    }
  }

  if (savedTomorrowPlan) delete plan.tomorrow;
  if (legacyDatedPlan) delete plan.weeklyPlan[today];
  await saveChanges();
}

function renderDailyQuests() {
  const container = document.getElementById("daily-quest-groups");
  const planGroups = appData.plan?.dailyQuestGroups || {};
  const questState = appData.today.dailyQuests;
  container.replaceChildren();

  DAILY_QUEST_ORDER.forEach((groupId) => {
    const config = planGroups[groupId];
    if (!config) return;

    const details = document.createElement("details");
    details.className = "daily-quest-group";
    details.open = config.collapsedByDefault !== true;

    const summary = document.createElement("summary");
    const title = document.createElement("span");
    title.className = "daily-quest-title";
    title.textContent = config.title;
    const progress = document.createElement("progress");
    progress.className = "daily-quest-progress";
    progress.setAttribute("aria-label", `${config.title} progress`);
    summary.append(title, progress);
    details.appendChild(summary);

    const taskList = document.createElement("div");
    taskList.className = "daily-quest-list";
    const tasks = getDailyQuestTasks(groupId);

    tasks.forEach((task) => {
      const row = document.createElement("div");
      row.className = "task-row daily-quest-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = isDailyQuestTaskComplete(questState[groupId], task);
      row.classList.toggle("checked", checkbox.checked);

      checkbox.addEventListener("change", async () => {
        const routineWasComplete = isRoutineComplete(appData.today);
        if (task.id === "primary") questState[groupId].done = checkbox.checked;
        else questState[groupId].completed[task.id] = checkbox.checked;
        row.classList.toggle("checked", checkbox.checked);
        updateDailyQuestProgress(groupId, details, questState);
        updateDailyQuestTotal();
        renderDailyStats();
        await saveChanges();
        if (!routineWasComplete && isRoutineComplete(appData.today)) await generateReward("comic");
      });

      const text = document.createElement("div");
      text.className = "daily-quest-item-text";
      text.textContent = task.text;
      renderLinkTask(text, task.text);

      const duration = document.createElement("label");
      duration.className = "daily-quest-duration";
      const durationInput = document.createElement("input");
      durationInput.type = "number";
      durationInput.min = "0";
      durationInput.step = "1";
      durationInput.value = String(task.time ?? 0);
      durationInput.className = "quest-duration-input";
      durationInput.setAttribute("aria-label", `${task.text} minutes`);
      const unit = document.createElement("small");
      unit.textContent = "m";
      duration.append(durationInput, unit);

      durationInput.addEventListener("change", async () => {
        const minutes = Number(durationInput.value);
        if (!Number.isFinite(minutes) || minutes < 0) {
          durationInput.value = String(task.time ?? 0);
          return;
        }
        if (task.id === "primary") config.time = minutes;
        else task.time = minutes;
        updateDailyQuestTotal();
        await saveChanges();
      });

      row.append(duration, text, checkbox);
      taskList.appendChild(row);
    });

    details.appendChild(taskList);
    container.appendChild(details);
    updateDailyQuestProgress(groupId, details, questState);
  });

  updateDailyQuestTotal();
}

function updateDailyQuestProgress(groupId, details, questState) {
  const tasks = getDailyQuestTasks(groupId, today, { dailyQuests: questState });
  const completed = tasks.filter((task) => isDailyQuestTaskComplete(questState[groupId], task)).length;
  const progress = details.querySelector(".daily-quest-progress");
  const allComplete = tasks.length > 0 && completed === tasks.length;
  details.classList.toggle("all-tasks-complete", allComplete);
  progress.max = Math.max(tasks.length, 1);
  progress.value = completed;
  progress.title = `${completed}/${tasks.length} complete`;
  if (allComplete) details.open = false;
}

function updateDailyQuestTotal() {
  const planGroups = appData.plan?.dailyQuestGroups || {};
  const questState = appData.today.dailyQuests || {};
  let totalMinutes = 0;
  let completedMinutes = 0;

  for (const groupId of DAILY_QUEST_ORDER) {
    const config = planGroups[groupId];
    if (!config) continue;

    const tasks = getDailyQuestTasks(groupId);
    for (const task of tasks) {
      const time = Math.max(Number(task.time) || 0, 0);
      totalMinutes += time;
      const complete = isDailyQuestTaskComplete(questState[groupId], task);
      if (complete) completedMinutes += time;
    }
  }

  const formatTime = (minutes) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  const progress = document.getElementById("daily-quest-time-progress");
  progress.max = Math.max(totalMinutes, 1);
  progress.value = completedMinutes;
  progress.setAttribute("aria-valuetext", `${formatTime(completedMinutes)} complete; ${formatTime(totalMinutes - completedMinutes)} left`);
  document.getElementById("daily-quest-remaining").textContent = formatTime(totalMinutes - completedMinutes);
}

// /* =========================
//    CHECK-IN
// ========================= */

async function loadCheckIn() {
  loadMoodCheckIn();
  loadTask("foodPlan");
  loadTask("water");
  loadLimits();
  initActivityPicker();
}

function loadLimits() {
  const limits = (appData.today.limits ||= { net: false, bed: false, snacks: false });
  if (limits.net === undefined) limits.net = limits.stream === true;
  delete limits.stream;
  document.querySelectorAll("[data-limit]").forEach((button) => {
    const limit = button.dataset.limit;
    const label = document.querySelector(`[data-limit-label="${limit}"]`);
    const markComplete = () => {
      button.disabled = true;
      button.style.opacity = "33%";
      label.style.opacity = "33%";
    };

    if (limits[limit]) markComplete();
    button.onclick = async () => {
      const wereComplete = areLimitsComplete(limits);
      limits[limit] = true;
      markComplete();
      renderDailyStats();
      await saveChanges();
      if (!wereComplete && areLimitsComplete(limits)) await generateReward("mem");
    };
  });
}

function loadMoodCheckIn() {
  const buttons = document.querySelectorAll(".mood-btn");
  buttons.forEach((button) => {
    button.onclick = async () => {
      const isFirstMood = !appData.today.ifCheckIn;
      const score = Number(button.dataset.score);
      appData.today.moodScore = score;
      let ifO = appData.today.moodNoteO || false;
      let ifCH = appData.today.moodNoteCH || false;
      let ifA = appData.today.moodNoteA || false;
      updateMoodButtons();

      const content = `
        <div class="mood-popup">
          <h3>Mood ${score}/5</h3>
            <div style="display:flex;gap:8px;padding:1.5rem 0;">
              <label><input type="checkbox" id="tracker_O" ${ifO ? "checked" : ""}> O</label>
              <label><input type="checkbox" id="tracker_CH" ${ifCH ? "checked" : ""}> CH</label>
              <label><input type="checkbox" id="tracker_A" ${ifA ? "checked" : ""}> A</label>
            </div>
          <textarea id="mood-note-input">${appData.today.moodNote || ""}</textarea>
          <button id="mood-note-save" class="action-btn">💾</button>
        </div>
      `;

      openReward(content);
      const textarea = document.getElementById("mood-note-input");
      if (textarea) textarea.focus();

      const saveButton = document.getElementById("mood-note-save");
      if (saveButton) {
        saveButton.onclick = async () => {
          appData.today.ifCheckIn = true;
          appData.today.moodNote = document.getElementById("mood-note-input").value.trim();
          appData.today.moodNoteO = document.getElementById("tracker_O").checked;
          appData.today.moodNoteCH = document.getElementById("tracker_CH").checked;
          appData.today.moodNoteA = document.getElementById("tracker_A").checked;
          await saveChanges();
          renderMoodChart();
          renderDailyStats();
          closeReward();

          if (score === 1 || score === 2) {
            showScreen("action-plan");
            const tab = score === 1 ? "tools" : "action";
            document.querySelector(`#action-plan .tab-btn[data-tab="${tab}"]`).click();
            if (score === 1 && !isFirstMood) openRandomTool();
          }
          if (isFirstMood) await generateReward("citation", score === 1 ? openRandomTool : null);
        };
      }
    };
  });

  updateMoodButtons();
  renderMoodChart();
}

function updateMoodButtons() {
  document.querySelectorAll(".mood-btn").forEach((button) => {
    const score = Number(button.dataset.score);
    button.classList.toggle("active", appData.today.moodScore === score);
  });
}

function changeActivityMinutes(delta) {
  const previousWeeklyMinutes = appData.weekly.activityMinutes;
  appData.today.activityMinutes = Math.max(0, Math.min(1000, appData.today.activityMinutes + delta));
  appData.weekly.activityMinutes = Math.max(0, Math.min(1000, appData.weekly.activityMinutes + delta));
  appData.today.ifActivityMinutes = true;
  renderDailyStats();
  document.getElementById("activity-minutes").textContent = appData.weekly.activityMinutes;
  return previousWeeklyMinutes <= appData.plan.activityMinutesTarget
    && appData.weekly.activityMinutes > appData.plan.activityMinutesTarget;
}

function initActivityPicker() {
  document.getElementById("activity-minutes").textContent = appData.weekly.activityMinutes;
  document.getElementById("activity-decrease").onclick = async () => {
    changeActivityMinutes(-15);
    await saveChanges();
  };
  document.getElementById("activity-increase").onclick = async () => {
    const crossedTarget = changeActivityMinutes(15);
    await saveChanges();
    if (crossedTarget) await generateReward("citation");
  };
}

/* =========================
    REWARDS
========================= */

async function generateReward(rewardType, onClose = null) {
  let content = "";
  if (rewardType === "comic") {
    const url = await getRandomImg("/comics");
    content = `<img src="${url}" style="width:100%">`;
  } else if (rewardType === "mem") {
    const url = await getRandomImg("/mems");
    content = `<img src="${url}" style="width:100%">`;
  } else if (rewardType === "citation") {
    content = await getRandomCitation();
  }
  openReward(content, onClose);
}

async function getRandomCitation() {
  const text = await readDataFile("Cytaty.md");
  const lines = text.split("\n");
  const citations = lines.filter((line) => line.trim().startsWith("-")).map((line) => line.trim().substring(1).trim());
  return getRandomItem(citations);
}

async function getRandomImg(path = "/comics") {
  try {
    const folder = path.replace(/^\/+/, "");
    const files = (await listDataFolder(folder)).filter((f) => f[".tag"] === "file");

    if (files.length === 0) {
      console.warn("No img found!");
      return null;
    }

    const randomFile = files[Math.floor(Math.random() * files.length)];
    return getDataFileUrl(`${folder}/${randomFile.name}`);
  } catch (err) {
    console.error("Error fetching img:", err);
    return null;
  }
}

function openReward(content, onClose = null) {
  const popup = document.getElementById("reward-popup");
  const box = document.getElementById("reward-content");

  rewardCloseHandler = onClose;
  box.innerHTML = content;
  box.onclick = (e) => e.stopPropagation();
  popup.classList.add("active");
}

function closeReward() {
  if (Date.now() < rewardLockedUntil) return;
  document.getElementById("reward-popup").classList.remove("active");
  const onClose = rewardCloseHandler;
  rewardCloseHandler = null;
  if (onClose) onClose();
}

window.closeReward = closeReward;

/* =========================
   STATS
========================= */
function renderDailyStats() {
  const t = appData.today;
  const w = appData.weekly;
  const routineComplete = isRoutineComplete(t);
  const limitsComplete = areLimitsComplete(t.limits);
  const perfectDay = routineComplete && limitsComplete && t.ifCheckIn && t.ifActivityMinutes && t.ifFoodPlan && t.ifWater;

  document.getElementById("daily-stats-perfect").classList.toggle("complete", perfectDay);
  document.getElementById("daily-stats-quests").classList.toggle("complete", routineComplete);
  document.getElementById("daily-stats-limits").classList.toggle("complete", limitsComplete);
  document.getElementById("daily-stats-mood").classList.toggle("complete", t.ifCheckIn);
  document.getElementById("daily-stats-activityMinutes").classList.toggle("complete", t.ifActivityMinutes);
  document.getElementById("daily-stats-food").classList.toggle("complete", t.ifFoodPlan && t.ifWater);

  document.getElementById("daily-stats-wt_passiveFun").classList.toggle("complete", w.ifWt_passiveFun);
  document.getElementById("daily-stats-wt_german").classList.toggle("complete", w.ifWt_german);
  document.getElementById("daily-stats-wt_sport").classList.toggle("complete", w.ifWt_sport);
  document.getElementById("daily-stats-wt_psychology").classList.toggle("complete", w.ifWt_psychology);
  document.getElementById("daily-stats-wt_monthlyGoals").classList.toggle("complete", w.ifWt_monthlyGoals);
  document.getElementById("daily-stats-wt_activeFun").classList.toggle("complete", w.ifWt_activeFun);
  document.getElementById("daily-stats-wt_volo").classList.toggle("complete", w.ifWt_volo);

  document.getElementById("daily-stats-perfect").textContent = `   ✨ ${appData.yearly.perfectDays || 0}`;
}

function setRingProgress(circle, percent) {
  if (!circle) return;
  percent = Number.isFinite(percent) ? percent : 0;
  percent = Math.max(0, Math.min(100, percent));

  const r = circle.getAttribute("r");
  const circumference = 2 * Math.PI * r;
  circle.style.strokeDasharray = circumference;
  const offset = circumference * (1 - percent / 100);
  circle.style.strokeDashoffset = offset.toFixed(0);
}

function setHalfRing(id, percent) {
  const el = document.getElementById(id);
  if (!el) return;
  percent = Number.isFinite(percent) ? percent : 0;
  percent = Math.max(0, Math.min(100, percent));
  const length = el.getTotalLength();
  el.style.strokeDasharray = length;
  el.style.strokeDashoffset = length;
  const offset = length * (1 - percent / 100);
  el.style.strokeDashoffset = offset;
}

function updateAllRings(monthlyValues, yearlyValues, rainbowValues) {
  monthlyValues.forEach((val, i) => {
    const ring = document.getElementById("ring" + (i + 1));
    setRingProgress(ring, (Number.isFinite(val) ? val : 0) * 100);
  });

  yearlyValues.forEach((val, i) => {
    const ring = document.getElementById("overlay" + (i + 1));
    const label = document.getElementById("p" + (i + 1));
    const percent = (Number.isFinite(val) ? val : 0) * 100;
    label.textContent = `${percent.toFixed(0)}%`;
    setRingProgress(ring, percent);
  });

  rainbowValues.forEach((val, i) => {
    setHalfRing("r" + (i + 1), (Number.isFinite(val) ? val : 0) * 100);
  });
}

function renderRingsStats() {
  const m = appData.monthly;
  const y = appData.yearly;

  updateAllRings(
    [m.activityMinutes / (dayOfMonth / 7), m.foodPlan / dayOfMonth, m.limits / dayOfMonth, m.checkIn / dayOfMonth, m.routine / dayOfMonth],
    [y.activityMinutes / (dayOfYear / 7), y.foodPlan / dayOfYear, y.limits / dayOfYear, y.checkIn / dayOfYear, y.routine / dayOfYear],

    [(y?.wt_volo * 7) / dayOfYear, (y?.wt_activeFun * 7) / dayOfYear, (y?.wt_monthlyGoals * 7) / dayOfYear, (y?.wt_psychology * 7) / dayOfYear, (y?.wt_sport * 7) / dayOfYear, (y?.wt_german * 7) / dayOfYear, (y?.wt_passiveFun * 7) / dayOfYear],
  );
}

function renderMoodChart() {
  const container = document.getElementById("mood-chart");
  if (!container) return;

  const dailyData = { ...(appData.daily || {}) };
  if (appData.today && Number(appData.today.moodScore) > 0) {
    dailyData[today] = { ...appData.today };
  }

  const allDates = Object.keys(dailyData).map((d) => new Date(d));
  if (!allDates.length) {
    container.innerHTML = "";
    return;
  }

  const latestDate = new Date(Math.max(...allDates));
  const earliestDate = new Date(Math.min(...allDates));

  const mondayOfLatest = new Date(latestDate);
  mondayOfLatest.setDate(mondayOfLatest.getDate() - ((mondayOfLatest.getDay() + 6) % 7));

  const mondayOfEarliest = new Date(earliestDate);
  mondayOfEarliest.setDate(mondayOfEarliest.getDate() - ((mondayOfEarliest.getDay() + 6) % 7));

  const weeks = [];
  for (let weekStart = new Date(mondayOfLatest); weekStart >= mondayOfEarliest; weekStart.setDate(weekStart.getDate() - 7)) {
    weeks.push(new Date(weekStart));
  }

  container.innerHTML = "";

  for (const weekStart of weeks) {
    for (let offset = 0; offset < 7; offset++) {
      const cellDate = new Date(weekStart);
      cellDate.setDate(cellDate.getDate() + offset);
      const dateKey = cellDate.toISOString().split("T")[0];
      const data = dailyData[dateKey];
      const score = data?.moodScore;
      const ifO = Number(data?.moodNoteO) || 0;
      const ifCH = Number(data?.moodNoteCH) || 0;
      const ifA = Number(data?.moodNoteA) || 0;
      const month = cellDate.toLocaleString("default", { month: "short" });
      const day = cellDate.getDate();
      const cell = document.createElement("div");
      cell.className = "mood-day-cell";
      if (score) {
        cell.classList.add(`score-${score}`);
      } else {
        cell.classList.add("empty");
      }

      if (ifO || ifCH || ifA) {
        cell.classList.add("additional");
      }

      if (day === 1) {
        cell.classList.add("month-start");
        cell.dataset.month = month;
      }

      cell.dataset.score = score;
      cell.dataset.date = dateKey;
      cell.textContent = String(day);

      cell.onclick = () => {
        openMoodEntryEditor(dateKey, data);
      };

      container.appendChild(cell);
    }
  }
}

function openMoodEntryEditor(dateKey, data = {}) {
  openReward(`<div class="mood-popup" id="mood-entry-editor"><h3>${dateKey}</h3></div>`);

  const editor = document.getElementById("mood-entry-editor");
  let moodScore = Number(data.moodScore) || 3;
  const scoreButtons = document.createElement("div");
  scoreButtons.className = "mood-button-row";
  for (let score = 1; score <= 5; score++) {
    const button = document.createElement("button");
    button.className = "mood-btn";
    button.dataset.score = String(score);
    button.textContent = ["😢", "😟", "😐", "🙂", "😄"][score - 1];
    button.classList.toggle("active", moodScore === score);
    button.onclick = () => {
      moodScore = score;
      scoreButtons.querySelectorAll(".mood-btn").forEach((scoreButton) => {
        scoreButton.classList.toggle("active", Number(scoreButton.dataset.score) === moodScore);
      });
    };
    scoreButtons.appendChild(button);
  }

  const noteLabel = document.createElement("label");
  noteLabel.textContent = "Note";
  const noteInput = document.createElement("textarea");
  noteInput.id = "mood-note-input";
  noteInput.value = data.moodNote || "";
  noteLabel.appendChild(noteInput);

  const saveButton = document.createElement("button");
  saveButton.className = "action-btn";
  saveButton.type = "button";
  saveButton.textContent = "💾";
  saveButton.onclick = async () => {
    let entry = appData.today;
    if (dateKey !== today) {
      entry = ensureDailyRecord(dateKey);
    }
    entry.moodScore = moodScore;
    entry.moodNote = noteInput.value.trim();
    await saveChanges();
    if (dateKey === today) {
      updateMoodButtons();
      renderDailyStats();
    }
    renderMoodChart();
    closeReward();
  };

  editor.append(scoreButtons, noteLabel, saveButton);
  noteInput.focus();
}

/* =========================
   PLAN
========================= */

async function loadPlan() {
  ensureWeeklyPlan();
  renderWeeklyPlan();
  renderTodayPlanEditor();
  renderMonthlyPlan();
}

function renderWeeklyPlan() {
  const plan = appData.plan;
  const rows = document.getElementById("weekly-plan-rows");
  rows.replaceChildren();
  WEEKDAYS.forEach((day) => {
    const row = document.createElement("tr");
    const dayCell = document.createElement("th");
    dayCell.scope = "row";
    dayCell.textContent = day.slice(0, 3).toUpperCase();
    row.appendChild(dayCell);
    WEEKLY_PLAN_FIELDS.forEach((field) => {
      const cell = document.createElement("td");
      const options = field.options ? plan[field.options] : null;
      const control = options ? document.createElement("select") : document.createElement("input");
      control.className = "weekly-plan-input";
      control.dataset.day = day;
      control.dataset.field = field.key;
      control.setAttribute("aria-label", `${day} ${field.label}`);
      if (options) {
        const emptyOption = document.createElement("option");
        emptyOption.value = "";
        emptyOption.textContent = "—";
        control.appendChild(emptyOption);
        options.forEach((task) => {
          const option = document.createElement("option");
          option.value = task;
          option.textContent = task;
          control.appendChild(option);
        });
      } else {
        control.type = "text";
      }
      control.value = appData.plan.weeklyPlan[day][field.key];
      control.addEventListener(options ? "change" : "input", () => {
        syncTodayPlanField(day, field.key, control.value);
      });
      cell.appendChild(control);
      row.appendChild(cell);
    });
    rows.appendChild(row);
  });

  document.getElementById("plan-save-weekly").onclick = saveWeeklyPlan;
}

function syncTodayPlanField(day, fieldKey, value) {
  const targetDate = dailyPlanTarget === "tomorrow" ? addDays(today, 1) : today;
  if (day !== getWeekdayForDate(targetDate)) return;
  if (dailyPlanTarget === "tomorrow") {
    const savedPlan = getSavedTomorrowPlan(targetDate);
    const weeklyValue = appData.plan.weeklyPlan[day]?.[fieldKey];
    if (savedPlan && Object.prototype.hasOwnProperty.call(savedPlan, fieldKey) && savedPlan[fieldKey] !== weeklyValue) return;
  }

  for (const groupId of TODAY_PLAN_GROUPS) {
    const config = appData.plan.dailyQuestGroups[groupId];
    if (config.planEditor?.weeklyField !== fieldKey || config.planEditor.weeklyTaskId !== undefined) continue;

    const list = document.querySelector(`#today-plan-${groupId} .today-plan-task-list`);
    if (!list) continue;

    let input = list.querySelector('.today-plan-task-text[data-task-id="primary"]');
    if (!input && value.trim()) {
      const row = createTodayPlanTaskRow(groupId, { id: "primary", text: value }, list.children.length);
      list.prepend(row);
      input = row.querySelector("input");
    }
    if (input) input.value = value;
  }
}

function renderMonthlyPlan() {
  const projectSelect = document.getElementById("monthly-plan-project");
  projectSelect.replaceChildren();
  appData.plan.yearlyTasks.forEach((project) => {
    const option = document.createElement("option");
    option.value = project;
    option.textContent = project;
    projectSelect.appendChild(option);
  });
  projectSelect.value = appData.plan.project;

  const weeks = document.getElementById("monthly-plan-weeks");
  weeks.replaceChildren();
  MONTHLY_PLAN_WEEKS.forEach((week) => {
    const row = document.createElement("label");
    row.className = "monthly-plan-week";
    row.htmlFor = `monthly-plan-${week.toLowerCase()}`;
    const label = document.createElement("span");
    label.textContent = week;
    const input = document.createElement("input");
    input.type = "text";
    input.id = row.htmlFor;
    input.className = "weekly-plan-input monthly-plan-input";
    input.dataset.week = week;
    input.value = appData.plan.monthlyPlan[week];
    row.append(label, input);
    weeks.appendChild(row);
  });
  document.getElementById("plan-save-monthly").onclick = saveMonthlyPlan;
}

function renderTodayPlanEditor() {
  const date = new Date(`${today}T00:00:00Z`);
  const dateNumber = String(date.getUTCDate()).padStart(2, "0");
  const monthLabel = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" })
    .format(date)
    .toLocaleUpperCase();
  document.getElementById("today-plan-date-label").textContent = `${dateNumber} ${monthLabel}`;
  document.getElementById("today-plan-heading").textContent = dayOfWeek;
  const targetCheckbox = document.getElementById("today-plan-target");
  targetCheckbox.checked = dailyPlanTarget === "tomorrow";
  targetCheckbox.onchange = () => {
    dailyPlanTarget = targetCheckbox.checked ? "tomorrow" : "today";
    renderTodayPlanEditor();
  };
  const container = document.getElementById("today-plan-tasks");
  container.replaceChildren();

  TODAY_PLAN_GROUPS.forEach((groupId) => {
    const section = document.createElement("div");
    section.className = "today-plan-section";
    section.id = `today-plan-${groupId}`;
    const header = document.createElement("div");
    header.className = "today-plan-section-heading";
    const heading = document.createElement("h4");
    heading.textContent = appData.plan.dailyQuestGroups[groupId].title;
    header.appendChild(heading);
    if (TODAY_PLAN_ADD_GROUPS.includes(groupId)) {
      const addButton = document.createElement("button");
      addButton.type = "button";
      addButton.className = "today-plan-add";
      addButton.textContent = "+";
      addButton.setAttribute("aria-label", `Add task to ${heading.textContent}`);
      addButton.onclick = () => addTodayTask(groupId);
      header.appendChild(addButton);
    }
    section.appendChild(header);

    const list = document.createElement("div");
    list.className = "today-plan-task-list";
    getPlanEditorTasks(groupId).forEach((task, index) => {
      list.appendChild(createTodayPlanTaskRow(groupId, task, index));
    });
    section.appendChild(list);
    container.appendChild(section);
  });
  document.getElementById("today-plan-error").hidden = true;
  document.getElementById("plan-save-daily").onclick = saveDailyPlan;
  const saveButton = document.getElementById("plan-save-daily");
  saveButton.setAttribute("aria-label", `Save ${dailyPlanTarget === "tomorrow" ? "tomorrow's" : "today's"} plan`);
  saveButton.title = `Save ${dailyPlanTarget === "tomorrow" ? "tomorrow's" : "today's"} plan`;
}

function createTodayPlanTaskRow(groupId, task, index, isNew = false) {
  const row = document.createElement("div");
  row.className = "today-plan-task-row";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "today-plan-task-text";
  input.value = task.text;
  input.placeholder = isNew ? "New task" : "";
  input.dataset.group = groupId;
  input.dataset.taskId = String(task.id);
  input.dataset.newTask = String(isNew);
  input.required = true;
  input.setAttribute("aria-label", `${appData.plan.dailyQuestGroups[groupId].title} task ${index + 1}`);
  row.appendChild(input);
  return row;
}

function addTodayTask(groupId) {
  const list = document.querySelector(`#today-plan-${groupId} .today-plan-task-list`);
  const taskId = `today-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const index = list.querySelectorAll(".today-plan-task-text").length;
  const input = createTodayPlanTaskRow(groupId, { id: taskId, text: "" }, index, true);
  list.appendChild(input);
  input.querySelector("input").focus();
  document.getElementById("today-plan-error").hidden = true;
}

function getDailyPlanInputs() {
  const inputs = Array.from(document.querySelectorAll(".today-plan-task-text"));
  const emptyInput = inputs.find((input) =>
    !input.value.trim() && !["mainTasksI", "mainTasksII"].includes(input.dataset.group)
  );
  if (emptyInput) {
    document.getElementById("today-plan-error").hidden = false;
    emptyInput.focus();
    return null;
  }
  document.getElementById("today-plan-error").hidden = true;
  return inputs;
}

async function saveDailyPlan() {
  const inputs = getDailyPlanInputs();
  if (!inputs) return;
  if (dailyPlanTarget === "tomorrow") {
    await saveTomorrowPlan(inputs);
    return;
  }

  const orderByGroup = new Map();
  inputs.forEach((input) => {
    const groupState = appData.today.dailyQuests[input.dataset.group];
    const newText = input.value.trim();
    if (!newText && ["mainTasksI", "mainTasksII"].includes(input.dataset.group)) {
      if (input.dataset.taskId === "primary") {
        groupState.task = "";
        groupState.done = false;
        groupState.planTaskRemoved = true;
      } else {
        groupState.extraTasks = groupState.extraTasks.filter((task) => String(task.id) !== input.dataset.taskId);
        delete groupState.completed[input.dataset.taskId];
      }
      return;
    }

    let task;
    if (input.dataset.newTask === "true") {
      task = { id: input.dataset.taskId, text: newText, time: 0 };
      groupState.extraTasks.push(task);
      groupState.completed[task.id] = false;
    } else {
      task = input.dataset.taskId === "primary"
        ? groupState
        : groupState.extraTasks.find((extraTask) => String(extraTask.id) === input.dataset.taskId);
    }
    const currentText = input.dataset.taskId === "primary" ? task.task : task.text;
    if (input.dataset.newTask !== "true" && newText !== currentText && input.dataset.taskId === "primary") {
      task.task = newText;
      task.done = false;
      delete groupState.planTaskRemoved;
    } else if (input.dataset.newTask !== "true" && newText !== currentText) {
      task.text = newText;
      groupState.completed[task.id] = false;
    }
    if (!orderByGroup.has(input.dataset.group)) orderByGroup.set(input.dataset.group, []);
    orderByGroup.get(input.dataset.group).push(task.id === undefined ? input.dataset.taskId : task.id);
  });
  for (const [groupId, taskOrder] of orderByGroup) {
    appData.today.dailyQuests[groupId].taskOrder = taskOrder;
  }

  renderDailyQuests();
  renderTodayPlanEditor();
  await saveChanges();
  showSaveToast("Daily plan saved.");
}

function createTomorrowPlan(date, inputs) {
  const weekday = getWeekdayForDate(date);
  const existingPlan = getSavedTomorrowPlan(date);
  const datePlan = { ...(appData.plan.weeklyPlan[weekday] || {}), ...(existingPlan || {}) };
  for (const groupId of TODAY_PLAN_GROUPS) {
    const field = appData.plan.dailyQuestGroups[groupId].planEditor.weeklyField;
    const groupInputs = inputs.filter((input) => input.dataset.group === groupId);
    const primaryInput = groupInputs.find((input) => input.dataset.taskId === "primary");

    if (groupId === "evening") {
      if (primaryInput) datePlan[field] = primaryInput.value.trim();
      continue;
    }

    datePlan[field] = primaryInput?.value.trim() || "";
    datePlan[TODAY_EXTRA_PLAN_FIELDS[groupId]] = groupInputs
      .filter((input) => input.dataset.taskId !== "primary")
      .map((input) => input.value.trim())
      .filter(Boolean);
  }
  return { date, ...datePlan };
}

async function saveTomorrowPlan(inputs) {
  const tomorrow = addDays(today, 1);
  appData.plan.tomorrow = createTomorrowPlan(tomorrow, inputs);
  delete appData.plan.weeklyPlan[tomorrow];
  await saveChanges();
  showSaveToast("Tomorrow's plan saved.");
}

async function saveWeeklyPlan() {
  const previousWeeklyPlan = appData.plan.weeklyPlan;
  const weeklyPlan = { ...previousWeeklyPlan };
  document.querySelectorAll("#weekly-plan-rows .weekly-plan-input").forEach((input) => {
    weeklyPlan[input.dataset.day] = {
      ...weeklyPlan[input.dataset.day],
      [input.dataset.field]: input.value.trim(),
    };
  });

  const tomorrowDate = addDays(today, 1);
  const tomorrowWeekday = getWeekdayForDate(tomorrowDate);
  const tomorrowOverrides = [
    appData.plan.tomorrow?.date === tomorrowDate ? appData.plan.tomorrow : null,
    weeklyPlan[tomorrowDate],
  ].filter(Boolean);
  for (const override of tomorrowOverrides) {
    for (const field of ["mti", "mtii", "evening"]) {
      if (Object.prototype.hasOwnProperty.call(override, field)
        && override[field] === previousWeeklyPlan[tomorrowWeekday]?.[field]) {
        override[field] = weeklyPlan[tomorrowWeekday]?.[field] || "";
      }
    }
  }

  appData.plan.weeklyPlan = weeklyPlan;

  const currentDayPlan = weeklyPlan[dayOfWeek];
  if (currentDayPlan) {
    for (const [groupId, config] of Object.entries(appData.plan.dailyQuestGroups)) {
      const editor = config.planEditor;
      if (!editor?.weeklyField) continue;
      const value = currentDayPlan[editor.weeklyField];
      if (editor.weeklyTaskId !== undefined) {
        const task = config.tasks?.find((item) => item.id === editor.weeklyTaskId);
        if (task && task.text !== value) {
          appData.today.dailyQuests[groupId].completed[task.id] = false;
          task.text = value;
        }
        continue;
      }

      const groupState = appData.today.dailyQuests[groupId];
      if (groupState.task !== value) {
        groupState.task = value;
        groupState.done = false;
      }
      if (value) delete groupState.planTaskRemoved;
      else groupState.planTaskRemoved = true;
    }
  }

  renderDailyQuests();
  renderTodayPlanEditor();
  await saveChanges();
  showSaveToast("Weekly plan saved.");
}

async function saveMonthlyPlan() {
  appData.plan.project = document.getElementById("monthly-plan-project").value;
  appData.plan.monthlyPlan = Object.fromEntries(MONTHLY_PLAN_WEEKS.map((week) => [
    week,
    document.getElementById(`monthly-plan-${week.toLowerCase()}`).value.trim(),
  ]));
  if (USE_LOCAL_DATA) localStorage.setItem("tracker-selected-project", appData.plan.project);
  await saveChanges();
  showSaveToast("Monthly plan saved.");
}

function showSaveToast(message) {
  const toast = document.getElementById("save-toast");
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(saveToastTimer);
  saveToastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 1000);
}

async function loadTools() {
  const toolsList = document.getElementById("tools-list");
  const randomButton = document.getElementById("random-tool");
  let tools = [];
  try {
    const entries = (await listDataFolder("tools")).filter((entry) => entry[".tag"] === "file");
    tools = entries.filter((entry) => /\.(png|jpe?g|svg|mp3|mp4)$/i.test(entry.name)).slice(0, 12);
  } catch (error) {
    console.error("Error loading tools:", error);
  }

  document.getElementById("mood-lifter-tool").onclick = openMoodLifter;
  document.getElementById("worry-tool").onclick = openWorryBox;
  document.getElementById("seven-minute-tool").onclick = openSevenMinuteBreathing;
  document.getElementById("breathing-tool").onclick = openBreathing;

  randomTools = tools.filter((tool) => tool.name.toLowerCase() !== "seven-minute-tool");
  toolsList.querySelectorAll(".dynamic-tool-btn").forEach((button) => button.remove());

  tools.forEach((tool) => {
    const button = document.createElement("button");
    button.className = "tool-btn dynamic-tool-btn";
    button.type = "button";
    button.textContent = tool.name.replace(/\.[^.]+$/, "");
    button.onclick = () => openTool(tool);
    toolsList.appendChild(button);
  });

  randomButton.onclick = openRandomTool;
  randomButton.disabled = !randomTools.length;
}

function openRandomTool() {
  if (randomTools.length) openTool(randomTools[Math.floor(Math.random() * randomTools.length)]);
}

async function openMoodLifter() {
  const text = await readDataFile("actionPlan/ml.md");
  const tasks = text
    .split(/\r?\n/)
    .map((line) => {
      const match = line.trim().match(/^-\s*([123])(INT|IN|OUT)([-+=])\s+(.+)$/);
      return match ? { energy: match[1], location: match[2], people: match[3], text: match[4].trim() } : null;
    })
    .filter(Boolean);

  if (!tasks.length) {
    openReward('<div class="tool-modal"><h3>Mood Lifter</h3><p>No Mood Lifter tasks found.</p><button id="tool-close" class="action-btn modal-close-btn" type="button">✔︎</button></div>');
    document.getElementById("tool-close").onclick = closeReward;
    return;
  }

  const filterValues = { energy: ["1", "2", "3"], location: ["IN", "OUT"], people: ["-", "+"] };
  const selected = { energy: new Set(filterValues.energy), location: new Set(filterValues.location), people: new Set(filterValues.people) };
  let taskCount = "1";

  const render = () => {
    const matchesLocation = (task) => (task.location === "INT" ? selected.location.size > 0 : selected.location.has(task.location));
    const matchesPeople = (task) => (task.people === "=" ? selected.people.size > 0 : selected.people.has(task.people));
    const matchingTasks = tasks.filter((task) => selected.energy.has(task.energy) && matchesLocation(task) && matchesPeople(task));
    const count = taskCount === "all" ? matchingTasks.length : Math.min(Number(taskCount), matchingTasks.length);
    const remainingTasks = [...matchingTasks];
    const displayedTasks =
      taskCount === "all"
        ? matchingTasks
        : Array.from({ length: count }, () => {
            const task = getRandomItem(remainingTasks);
            remainingTasks.splice(remainingTasks.indexOf(task), 1);
            return task;
          });
    const taskList = displayedTasks.length ? displayedTasks.map((task) => `<li>${task.text}</li>`).join("") : "<li>No matching tasks.</li>";
    const content = document.getElementById("reward-content");
    const options = (dimension, values, type = "checkbox") => values.map(([value, label] = [values, values]) => `<label><input type="${type}" name="mood-${dimension}" data-dimension="${dimension}" data-filter="${value}">${label}</label>`).join("");
    content.innerHTML = `<div class="tool-modal mood-lifter-modal"><h3>Mood Lifter</h3><div class="mood-lifter-filters"><fieldset><legend>⚡ Energy</legend>${options(
      "energy",
      filterValues.energy.map((value) => [value, value]),
    )}</fieldset><fieldset><legend>📍</legend>${options(
      "location",
      filterValues.location.map((value) => [value, value]),
    )}</fieldset><fieldset><legend>👥</legend>${options(
      "people",
      filterValues.people.map((value) => [value, value]),
    )}</fieldset><fieldset><legend>Tasks</legend>${options(
      "taskCount",
      [
        ["1", "1"],
        ["3", "3"],
        ["all", "All"],
      ],
      "radio",
    )}</fieldset></div><ul class="mood-lifter-list">${taskList}</ul><div class="mood-lifter-actions"><button id="mood-lifter-random" class="action-btn" type="button">🎲</button><button id="tool-close" class="action-btn modal-close-btn" type="button">✔︎</button></div></div>`;
    content.querySelectorAll("input[data-filter]").forEach((input) => {
      input.checked = input.dataset.dimension === "taskCount" ? input.dataset.filter === taskCount : selected[input.dataset.dimension].has(input.dataset.filter);
      input.onchange = () => {
        if (input.dataset.dimension === "taskCount") taskCount = input.dataset.filter;
        else if (input.checked) selected[input.dataset.dimension].add(input.dataset.filter);
        else selected[input.dataset.dimension].delete(input.dataset.filter);
        render();
      };
    });
    document.getElementById("mood-lifter-random").onclick = render;
    document.getElementById("tool-close").onclick = closeReward;
  };

  openReward('<div class="tool-modal mood-lifter-modal"><h3>Loading Mood Lifter...</h3></div>');
  render();
}

async function openTool(tool) {
  const fileUrl = await getDataFileUrl(tool.path_display);
  const extension = tool.name.split(".").pop().toLowerCase();
  const mediaTag = extension === "mp3" ? "audio" : extension === "mp4" ? "video" : "img";
  openReward(`
    <div class="tool-modal">
      <h3>${tool.name.replace(/\.[^.]+$/, "")}</h3>
      <${mediaTag} id="tool-media" src="${fileUrl}" controls autoplay></${mediaTag}>
      <button id="tool-close" class="action-btn modal-close-btn" type="button">✔︎</button>
    </div>
  `);
  document.getElementById("tool-close").onclick = closeReward;
}

async function openSevenMinuteBreathing() {
  const fileUrl = await getDataFileUrl("tools/NoiseWave15.mp3");
  const duration = 7 * 60;
  rewardLockedUntil = Date.now() + duration * 1000;
  openReward(`
    <div class="tool-modal breathing-modal">
      <h3>7m</h3>
      <div class="breathing-ring" aria-label="Breathing animation"><span></span><span></span><span></span></div>
      <audio id="breathing-audio" src="${fileUrl}" autoplay loop></audio>
      <button id="breathing-close" class="action-btn modal-close-btn" type="button" disabled>07:00</button>
    </div>
  `);

  const closeButton = document.getElementById("breathing-close");
  const timer = closeButton;
  const updateTimer = () => {
    const remaining = Math.max(0, Math.ceil((rewardLockedUntil - Date.now()) / 1000));
    timer.textContent = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
    if (!remaining) {
      rewardLockedUntil = 0;
      document.getElementById("breathing-audio").pause();
      document.getElementById("breathing-audio").currentTime = 0;
      closeButton.disabled = false;
      closeButton.textContent = "✔︎";
      closeButton.onclick = closeReward;
      return;
    }
    window.setTimeout(updateTimer, 1000);
  };
  updateTimer();
  document
    .getElementById("breathing-audio")
    .play()
    .catch(() => {});
}

function openBreathing() {
  const duration = 15 * 60;
  const endTime = Date.now() + duration * 1000;
  openReward(`
    <div class="tool-modal breathing-modal silent-breathing-modal">
      <h3>Breathing</h3>
      <div class="single-breathing-ring" aria-label="Breathing animation">
        <span id="silent-breathing-time">15:00</span>
      </div>
      <button id="silent-breathing-close" class="action-btn modal-close-btn" type="button">✔︎</button>
    </div>
  `);

  const timer = document.getElementById("silent-breathing-time");
  const updateTimer = () => {
    const remaining = Math.max(0, Math.ceil((endTime - Date.now()) / 1000));
    timer.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
    if (remaining) window.setTimeout(updateTimer, 1000);
  };
  updateTimer();
  document.getElementById("silent-breathing-close").onclick = closeReward;
}

function openWorryBox() {
  openReward(`
    <div class="tool-modal worry-modal">
      <h3>Worry Box</h3>
      <textarea id="worry-box-input" placeholder="Write it down...">${appData.today.worryBox || ""}</textarea>
      <button id="worry-box-save" class="action-btn modal-close-btn" type="button">✔︎</button>
    </div>
  `);
  const input = document.getElementById("worry-box-input");
  input.focus();
  document.getElementById("worry-box-save").onclick = async () => {
    appData.today.worryBox = input.value.trim();
    await saveChanges();
    closeReward();
  };
}

/* =========================
  UTILS
========================= */
document.getElementById("daily-stats").onclick = () => generateDayilyReport(appData);

async function generateDayilyReport(data) {
  const t = data.today;
  const now = new Date();
  const dateStr = now.toLocaleDateString("en-GB").replace(/\//g, "/").slice(0, 10);

  const check = (val) => (val ? "✓" : "✗");
  const foodParts = [];
  if (t.ifFoodPlan) foodParts.push("plan");
  if (t.ifWater) foodParts.push("h2o");
  const foodLine = foodParts.join(", ");

  const text = `${dateStr}
🎯 ${check(isRoutineComplete(t))}
🌙 ${check(t.limits?.net)} ${check(t.limits?.bed)} ${check(t.limits?.snacks)}
😶 ${check(t.ifCheckIn)}
🍽 ${foodLine}
🏃 ${data.weekly.activityMinutes}`;

  navigator.clipboard.writeText(text).catch((err) => console.error("Clipboard error:", err));
  if (areDailyGoalsComplete(t)) await generateReward("comic");
}

function showScreen(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
}

window.showScreen = showScreen;

function initTabs(sectionId) {
  const section = document.getElementById(sectionId);
  if (!section) return;

  const buttons = section.querySelectorAll(".tab-btn[data-tab]");
  buttons.forEach((button) => {
    button.onclick = () => {
      // console.log(`Tab click: ${button.dataset.tab} in section ${sectionId}`);
      const tab = button.dataset.tab;
      buttons.forEach((btn) => btn.classList.toggle("active", btn === button));
      section.querySelectorAll(".tab-content").forEach((content) => {
        content.classList.toggle("active", content.dataset.tab === tab);
      });
    };
  });
}

function getRandomItem(array) {
  return array[Math.floor(Math.random() * array.length)];
}

function capitalize(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}
