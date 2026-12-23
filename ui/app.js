const tauriInvoke = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
const tauriListen = window.__TAURI__?.event?.listen;
const invoke = (command, args = {}) => {
  if (!tauriInvoke) {
    return Promise.reject(new Error('当前页面未连接到 Tauri 后端。请使用 npm run dev 启动桌面窗口，不要直接打开 ui/index.html。'));
  }
  return tauriInvoke(command, args);
};
const $ = (id) => document.getElementById(id);
const APP_VERSION = '1.0.18';
const THEME_MODES = new Set(['auto', 'light', 'dark']);
const pad = (n) => String(n).padStart(2, '0');
function isoDate(d) { return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
let selected = isoDate(new Date());
let viewMonth = (() => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), 1); })();
let statsMonth = (() => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), 1); })();
let monthRecords = [];
let statsRecords = [];
let currentRecord = null;
let recordFormSnapshot = null;
let recordLoadSequence = 0;
let toastTimer;
let liveOvertimeExpectedEnd = null;
let liveOvertimeDayType = null;
let liveOvertimeDayStart = null;
let liveOvertimeUnlockStart = null;
let liveOvertimeBaseMinutes = 0;
const monthSyncInFlight = new Map();
let updateCheckInFlight = null;
let systemThemeQuery = null;

function applyTheme(mode) {
  const normalized = THEME_MODES.has(mode) ? mode : 'auto';
  if (systemThemeQuery) systemThemeQuery.removeEventListener('change', onSystemThemeChange);
  systemThemeQuery = normalized === 'auto' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  document.documentElement.dataset.theme = normalized === 'auto'
    ? (systemThemeQuery.matches ? 'dark' : 'light')
    : normalized;
  if (systemThemeQuery) systemThemeQuery.addEventListener('change', onSystemThemeChange);
}
function onSystemThemeChange() {
  applyTheme('auto');
}

function setToast(message, type = 'success') {
  const el = $('toast'); el.textContent = message; el.className = `toast show ${type}`;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.className = 'toast', 4500);
}
function prettyDate(day) {
  const d = new Date(`${day}T00:00:00`);
  return new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'long',day:'numeric',weekday:'long'}).format(d);
}
function hourText(minutes) { return `${Math.floor(minutes/60)}小时${minutes%60 ? ` ${minutes%60}分` : ''}`; }
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char])); }
function statusClass(status) {
  if (status === '正常') return 'status-ok';
  if (status === '进行中' || status === '待打卡') return 'status-muted';
  if (status === '待补录') return 'status-muted';
  if (status === '人工修改') return 'status-warn';
  return 'status-error';
}
function showView(name) {
  document.querySelectorAll('.view').forEach(el => el.classList.remove('active-view'));
  $(`view-${name}`).classList.add('active-view');
  document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.view === name));
  const labels = {today:['考勤工作台','概览'],calendar:['每日记录','月度日历'],stats:['统计分析','统计报表'],settings:['偏好设置','应用设置']};
  $('top-eyebrow').textContent = labels[name][0]; $('page-title').textContent = labels[name][1];
  $('top-actions').classList.toggle('hidden', name !== 'today');
  if (name === 'calendar') loadMonth();
  if (name === 'stats') loadStatsMonth();
  if (name === 'settings') loadSettings();
}
function focusToday() {
  const now = new Date();
  selected = isoDate(now);
  viewMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  $('selected-date').value = selected;
  showView('today');
  loadRecord();
}
async function loadRecord() {
  const requestedDay = selected;
  const sequence = ++recordLoadSequence;
  $('selected-date').value = requestedDay;
  $('today-long-date').textContent = prettyDate(requestedDay);
  $('banner-title').textContent = requestedDay === isoDate(new Date()) ? '今天的考勤' : `${requestedDay} 的考勤`;
  try {
    const result = await invoke('get_record', {day:requestedDay});
    if (sequence !== recordLoadSequence || requestedDay !== selected) return;
    currentRecord = result.record;
    renderRecord(result.record, result.events || []);
  } catch (e) {
    if (sequence === recordLoadSequence && requestedDay === selected) setToast(String(e), 'error');
  }
}
function renderRecord(r, events) {
  $('metric-start').textContent = r.start_time || '--:--';
  $('metric-expected').textContent = r.expected_end || '--:--';
  const orderedEvents = [...events].sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp));
  let activeUnlock = null;
  for (const event of orderedEvents) {
    const eventTime = new Date(event.timestamp);
    if (event.kind === 'unlock' || event.kind === 'startup') activeUnlock ??= eventTime;
    if (event.kind === 'lock' || event.kind === 'shutdown') activeUnlock = null;
  }
  const todayRecordIsOpen = selected === isoDate(new Date()) && !r.manual && activeUnlock !== null;
  $('metric-end').textContent = todayRecordIsOpen ? '--:--' : (r.end_time || '--:--');
  $('metric-overtime').innerHTML = `${(r.overtime_minutes/60).toFixed(r.overtime_minutes%60 ? 1 : 0)}<span>小时</span>`;
  $('overtime-detail').textContent = r.status === '请假'
    ? '请假当天不计算加班'
    : r.day_type === 'workday'
      ? '工作日需满2小时才计加班'
      : '连续解锁满30分钟后计入加班';
  liveOvertimeDayType = todayRecordIsOpen ? r.day_type : null;
  liveOvertimeExpectedEnd = r.day_type === 'workday' && todayRecordIsOpen && r.expected_end
    ? new Date(`${selected}T${r.expected_end}:00`)
    : null;
  const firstUnlock = orderedEvents.find(event => event.kind === 'unlock' || event.kind === 'startup');
  liveOvertimeDayStart = todayRecordIsOpen && firstUnlock ? new Date(firstUnlock.timestamp) : null;
  liveOvertimeUnlockStart = todayRecordIsOpen ? activeUnlock : null;
  liveOvertimeBaseMinutes = r.overtime_minutes;
  updateLiveOvertime();
  const subtitles = {
    '正常':'已根据本机锁屏、解锁及开关机事件完成计算',
    '进行中':'当天记录仍在进行，后续锁屏或关机时会补记下班时间',
    '待打卡':'当天尚未检测到上班事件',
    '无打卡记录':'工作日未检测到上班或启动记录，请核对并手动补录',
    '迟到':'到岗时间超出设置的弹性范围，请核对打卡记录',
    '提前下班':'结束时间早于预计下班时间，请核对记录',
    '人工修改':'此日期包含手动修正',
    '整夜未锁':'未检测到结束锁屏或关机，已按 02:00 截止',
    '请假':'全天请假，系统事件和手动记录均不参与计算',
  };
  $('banner-subtitle').textContent = subtitles[r.status] || '记录存在缺失，可同步事件或手动补充';
  $('record-status').textContent = r.status; $('record-status').className = `status-pill ${statusClass(r.status)}`;
  $('day-type-label').textContent = r.day_type === 'workday' ? '工作日' : '休息日';
  $('edit-start').value = r.start_time || ''; $('edit-end').value = todayRecordIsOpen ? '' : (r.end_time || '');
  $('edit-overtime').value = (r.overtime_minutes / 60) || 0; $('edit-note').value = r.note || '';
  $('source-note').textContent = r.status === '请假' ? '数据来源：请假设置' : (r.manual ? '数据来源：人工修改' : '数据来源：系统事件 / 规则计算');
  recordFormSnapshot = getRecordFormValues();
  $('save-record').disabled = true;
  $('clear-record-modifications').classList.toggle('hidden', !r.manual);
  for (const id of ['edit-start','edit-end','edit-overtime','edit-note']) $(id).disabled = r.status === '请假';
  $('save-record').disabled = true;
  $('event-count').textContent = `${events.length} 条`;
  $('event-list').innerHTML = r.status === '请假'
    ? '<div class="empty-state">全天请假<br>系统事件和手动记录不参与计算</div>'
    : events.length ? [...events].sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp)).map(e => {
    const t = new Date(e.timestamp).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
    const lock = e.kind === 'lock' || e.kind === 'shutdown';
    const label = e.kind === 'shutdown' ? '系统关机时间' : e.kind === 'startup' ? '系统开机时间' : e.kind === 'ignored_startup' ? '系统开机时间（非正常重启，不计考勤）' : lock ? '锁定电脑' : '解锁电脑';
    return `<div class="event-row ${lock?'lock':''}"><i class="event-dot"></i><span class="event-kind">${label}${e.source === 'manual'?' · 手动':''}</span><time class="event-time">${t}</time></div>`;
  }).join('') : '<div class="empty-state">尚无锁屏、解锁或开关机事件<br>可同步系统记录，或直接填写当日时间</div>';
}
function getRecordFormValues() {
  return JSON.stringify({
    start: $('edit-start').value || '',
    end: $('edit-end').value || '',
    overtime: Number($('edit-overtime').value || 0),
    note: $('edit-note').value || '',
  });
}
function updateRecordFormDirtyState() {
  $('save-record').disabled = recordFormSnapshot === null || getRecordFormValues() === recordFormSnapshot;
}
function confirmClearModifications(day) {
  const dialog = $('confirm-clear-dialog');
  $('confirm-clear-description').textContent = `${day} 的上下班时间和加班时长将根据系统事件与考勤规则重新计算。`;
  dialog.classList.remove('hidden');
  $('confirm-clear-accept').focus();
  return new Promise(resolve => {
    const finish = value => {
      dialog.classList.add('hidden');
      $('confirm-clear-accept').removeEventListener('click', accept);
      $('confirm-clear-cancel').removeEventListener('click', cancel);
      dialog.removeEventListener('click', backdropClick);
      document.removeEventListener('keydown', escapeKey);
      resolve(value);
    };
    const accept = () => finish(true);
    const cancel = () => finish(false);
    const backdropClick = event => { if (event.target === dialog) cancel(); };
    const escapeKey = event => { if (event.key === 'Escape') cancel(); };
    $('confirm-clear-accept').addEventListener('click', accept);
    $('confirm-clear-cancel').addEventListener('click', cancel);
    dialog.addEventListener('click', backdropClick);
    document.addEventListener('keydown', escapeKey);
  });
}
function updateLiveOvertime() {
  if (!liveOvertimeDayType) return;
  const now = new Date();
  if (isoDate(now) !== selected) { liveOvertimeDayType = null; return; }
  if (!liveOvertimeUnlockStart) return;
  const unlockedSeconds = Math.floor((now - liveOvertimeUnlockStart) / 1000);
  if (unlockedSeconds < 30 * 60) {
    $('overtime-detail').textContent = '连续解锁满30分钟后计入加班';
    return;
  }
  const overtimeStart = liveOvertimeDayType === 'workday' ? liveOvertimeExpectedEnd : liveOvertimeDayStart;
  if (!overtimeStart || Number.isNaN(overtimeStart.getTime())) return;
  const elapsedSeconds = Math.floor((now - overtimeStart) / 1000);
  if (liveOvertimeDayType === 'workday' && elapsedSeconds < 2 * 60 * 60) {
    $('overtime-detail').textContent = '工作日需满2小时才计加班';
    return;
  }
  if (elapsedSeconds <= 0) return;
  const intervalSeconds = 30 * 60;
  const intervals = Math.floor(elapsedSeconds / intervalSeconds);
  const countableMinutes = Math.max(liveOvertimeBaseMinutes, intervals * 30);
  $('metric-overtime').innerHTML = `${(countableMinutes / 60).toFixed(countableMinutes % 60 ? 1 : 0)}<span>小时</span>`;
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  $('overtime-detail').textContent = `实时加班 ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}
async function loadMonth() {
  const year = viewMonth.getFullYear(), month = viewMonth.getMonth()+1;
  $('calendar-month-label').textContent = `${year} 年 ${month} 月`;
  try {
    const key=`${year}-${pad(month)}`;
    if (!monthSyncInFlight.has(key)) {
      const sync=invoke('sync_month_events',{year,month})
        .then(()=>({ok:true}))
        .catch(error=>{setToast(`自动同步 ${key} 系统事件失败：${error}`,'error');return {ok:false};});
      monthSyncInFlight.set(key,sync);
    }
    const syncResult=await monthSyncInFlight.get(key);
    if (!syncResult.ok) monthSyncInFlight.delete(key);
    monthRecords = await invoke('get_month',{year,month}); renderMonth();
  }
  catch(e) { setToast(String(e),'error'); }
}
async function loadStatsMonth() {
  const year = statsMonth.getFullYear(), month = statsMonth.getMonth() + 1;
  $('stats-month-label').textContent = `${year} 年 ${month} 月统计`;
  try {
    const key = `${year}-${pad(month)}`;
    if (!monthSyncInFlight.has(key)) {
      const sync = invoke('sync_month_events',{year,month})
        .then(() => ({ok:true}))
        .catch(error => { setToast(`自动同步 ${key} 系统事件失败：${error}`,'error'); return {ok:false}; });
      monthSyncInFlight.set(key, sync);
    }
    const syncResult = await monthSyncInFlight.get(key);
    if (!syncResult.ok) monthSyncInFlight.delete(key);
    statsRecords = await invoke('get_month',{year,month});
    renderStats();
  } catch(e) { setToast(String(e),'error'); }
}
function renderMonth() {
  const first = new Date(viewMonth.getFullYear(),viewMonth.getMonth(),1);
  const offset = first.getDay();
  const gridStart = new Date(first); gridStart.setDate(1-offset);
  const byDay = new Map(monthRecords.map(r=>[r.day,r]));
  const cells=[];
  for(let i=0;i<42;i++) {
    const d=new Date(gridStart); d.setDate(gridStart.getDate()+i); const key=isoDate(d); const r=byDay.get(key);
    const outside=d.getMonth()!==viewMonth.getMonth();
    const alert=r && isAnomaly(r.status);
    const weekend=d.getDay()===0||d.getDay()===6;
    const workday=r?.day_type==='workday';
    const marker=r?.calendar_marker||'';
    const showMarker=marker&&marker!=='调';
    const markerClass=marker==='休'?'holiday':marker==='班'?'makeup':marker==='公司'?'company':'manual-day';
    const leave=r?.status==='请假';
    const endLabel=r?.status==='整夜未锁'||!r?.end_time?'未锁':r.end_time;
    const timeLabel=r?.start_time?`${r.start_time} → ${endLabel}`:(r?.status==='整夜未锁'?'未锁':'');
    const holidayName=r?.calendar_name?`<span class="cell-name">${escapeHtml(r.calendar_name)}</span>`:'';
    const title=[r?.calendar_name,marker==='调'?'手动调整':null,r?.status].filter(Boolean).join(' · ');
    cells.push(`<button class="calendar-cell ${outside?'outside':''} ${weekend?'weekend':''} ${workday?'workday':''} ${key===selected?'selected':''} ${key===isoDate(new Date())?'today':''} ${alert?'alert':''} ${leave?'leave':''} ${marker&&!leave?`marked ${markerClass}`:''}" data-day="${key}" title="${escapeHtml(title)}"><span class="cell-head"><span class="cell-day">${d.getDate()}</span>${showMarker&&!leave?`<span class="cell-marker ${markerClass}">${escapeHtml(marker)}</span>`:''}</span>${leave?'<span class="cell-status">请假</span>':`${holidayName}${timeLabel?`<span class="cell-time">${escapeHtml(timeLabel)}</span>`:''}${r?.overtime_minutes?`<span class="cell-ot">加班 ${r.overtime_minutes/60}h</span>`:''}${alert?`<span class="cell-status">${escapeHtml(r.status)}</span>`:''}`}</button>`);
  }
  $('month-grid').innerHTML=cells.join('');
  $('month-grid').querySelectorAll('[data-day]').forEach(el=>{
    el.addEventListener('click',()=>{if(el.classList.contains('leave')) return;selected=el.dataset.day;loadRecord();renderMonth();showView('today');});
    el.addEventListener('contextmenu',event=>{event.preventDefault();showCalendarMenu(el,event.clientX,event.clientY);});
  });
  const total=monthRecords.reduce((n,r)=>n+r.overtime_minutes,0);
  $('month-overtime').textContent=`${(total/60).toFixed(total%60?1:0)} 小时`;
  $('month-anomalies').textContent=`${monthRecords.filter(r=>isAnomaly(r.status)).length} 天`;
  $('month-workdays').textContent=`${monthRecords.filter(r=>r.day_type==='workday'&&r.start_time).length} 天`;
}
function closeCalendarMenu() { $('calendar-context-menu')?.classList.add('hidden'); }
function showCalendarMenu(cell,x,y) {
  const day=cell.dataset.day;
  const record=monthRecords.find(item=>item.day===day);
  const menu=$('calendar-context-menu');
  menu.dataset.day=day;
  menu.querySelector('[data-action="workday"]').classList.toggle('hidden',record?.day_type!=='restday');
  menu.querySelector('[data-action="restday"]').classList.toggle('hidden',record?.day_type!=='workday');
  menu.querySelector('[data-action="leave"]').classList.toggle('hidden',record?.day_type!=='workday');
  menu.style.left=`${Math.min(x,window.innerWidth-190)}px`;
  menu.style.top=`${Math.min(y,window.innerHeight-150)}px`;
  menu.classList.remove('hidden');
}
document.addEventListener('click',event=>{if(!event.target.closest('#calendar-context-menu')) closeCalendarMenu();});
$('calendar-context-menu').addEventListener('click',event=>{
  const action=event.target.closest('[data-action]')?.dataset.action;
  if(action) runCalendarAction(action,$('calendar-context-menu').dataset.day);
});
document.addEventListener('keydown',event=>{if(event.key==='Escape') closeCalendarMenu();});
async function runCalendarAction(action,day) {
  closeCalendarMenu();
  try {
    if(action==='leave') await invoke('set_day_leave',{day});
    if(action==='workday') await invoke('set_day_type',{day,selectedType:'workday'});
    if(action==='restday') await invoke('set_day_type',{day,selectedType:'restday'});
    if(action==='reset') await invoke('clear_record_modifications',{day});
    await loadMonth();
    if(selected===day) await loadRecord();
    setToast(action==='leave'?`${day} 已设为请假`:action==='workday'?`${day} 已设为上班日`:action==='restday'?`${day} 已设为休息日`:`${day} 数据已重置并重新计算`);
  } catch(error) { setToast(String(error),'error'); }
}
function renderStats() {
  const total=statsRecords.reduce((n,r)=>n+r.overtime_minutes,0);
  $('stats-hours').textContent=`${(total/60).toFixed(total%60?1:0)} 小时`;
  $('stats-days').textContent=`${statsRecords.filter(r=>r.overtime_minutes>0).length} 个加班日`;
  $('stats-anomalies').textContent=`${statsRecords.filter(r=>isAnomaly(r.status)).length} 天`;
  $('stats-manual').textContent=`${statsRecords.filter(r=>r.manual).length} 天`;
  $('stats-table').innerHTML=statsRecords.map(r=>{
    const status=r.day_type==='restday'&&r.status==='待补录'?'':r.status;
    const warning=r.day_type==='workday'&&['迟到','提前下班','无打卡记录'].includes(status);
    return `<tr><td>${r.day}</td><td>${r.day_type==='workday'?'工作日':'休息日'}</td><td>${r.start_time||'—'}</td><td>${r.expected_end||'—'}</td><td>${r.end_time||'—'}</td><td>${r.overtime_minutes?hourText(r.overtime_minutes):'—'}</td><td>${status?`<span class="table-status ${warning?'table-status-warn':''}">${escapeHtml(status)}</span>`:''}</td></tr>`;
  }).join('');
}
function isAnomaly(status) {
  return ['无打卡记录','迟到','提前下班','整夜未锁','事件不完整','请假'].includes(status);
}
async function loadSettings() {
  try {
    const s=await invoke('get_settings'); $('autostart').checked=s.autostart; $('data-path').textContent=s.data_path;
    $('theme-mode').value = s.theme || 'auto'; applyTheme($('theme-mode').value);
    $('work-start').value=s.attendance.work_start;
    $('work-end').value=s.attendance.work_end;
    $('flexible-enabled').checked=s.attendance.flexible_enabled;
    $('flexible-minutes').value=s.attendance.flexible_minutes;
    $('flexible-minutes').disabled=!s.attendance.flexible_enabled;
    $('notify-at-end').checked=s.attendance.notify_at_end;
    $('notify-first-unlock').checked=s.attendance.notify_first_unlock;
    return s;
  } catch(e) { setToast(String(e),'error'); return null; }
}
function checkForUpdates(silent = false) {
  if (updateCheckInFlight) {
    if (!silent) {
      $('update-dialog').classList.remove('hidden');
      $('update-status').textContent = '正在连接 GitHub 检查最新版本…';
      return updateCheckInFlight.then(release => {
        if (release && !release.update_available) {
          $('update-status').textContent = `当前版本 ${release.current_version} 已是最新版本。`;
        }
      });
    }
    return updateCheckInFlight;
  }
  updateCheckInFlight = checkForUpdatesOnce(silent).finally(() => { updateCheckInFlight = null; });
  return updateCheckInFlight;
}
async function checkForUpdatesOnce(silent = false) {
  const status = $('update-status');
  const notes = $('update-notes');
  const open = $('update-open');
  const install = $('update-install');
  const fallback = $('update-fallback');
  const progress = $('update-progress');
  if (!silent) $('update-dialog').classList.remove('hidden');
  status.textContent = '正在连接 GitHub 检查最新版本…';
  notes.classList.add('hidden');
  open.classList.add('hidden');
  install.classList.add('hidden');
  fallback.classList.add('hidden');
  progress.classList.add('hidden');
  try {
    const release = await invoke('check_for_updates');
    await invoke('mark_updates_checked');
    if (!release.update_available) {
      if (!silent) status.textContent = `当前版本 ${release.current_version} 已是最新版本。`;
      return release;
    }
    $('update-dialog').classList.remove('hidden');
    status.textContent = `发现新版本 ${release.latest_version}（当前版本 ${release.current_version}）。`;
    if (release.notes) {
      notes.textContent = release.notes;
      notes.classList.remove('hidden');
    }
    open.dataset.url = release.html_url;
    fallback.dataset.url = release.html_url;
    open.dataset.downloadUrl = release.download_url;
    open.dataset.digest = release.digest || '';
    open.classList.remove('hidden');
    return release;
  } catch (error) {
    if (!silent) status.textContent = `检查失败：${String(error)}`;
    return null;
  }
}
async function downloadUpdate() {
  const open = $('update-open');
  const install = $('update-install');
  const fallback = $('update-fallback');
  const progress = $('update-progress');
  const status = $('update-status');
  open.disabled = true;
  fallback.classList.add('hidden');
  progress.value = 0;
  progress.classList.remove('hidden');
  status.textContent = '正在下载更新安装包…';
  open.textContent = '正在下载…';
  try {
    const path = await invoke('download_update', {downloadUrl:open.dataset.downloadUrl, expectedDigest:open.dataset.digest || null});
    install.dataset.path = path;
    status.textContent = '更新已下载完成，点击“确认升级”后将关闭软件并启动安装程序。';
    open.classList.add('hidden');
    install.classList.remove('hidden');
  } catch (error) {
    status.textContent = `下载失败：${String(error)}`;
    open.disabled = false;
    open.textContent = '重新下载';
    fallback.classList.remove('hidden');
  }
}
async function checkForUpdatesDaily() {
  try {
    if (await invoke('should_check_updates')) await checkForUpdates(true);
  } catch (_) { /* Daily checks are silent; manual checks show errors. */ }
}
function downloadFile(filename,content,type) {
  const blob=new Blob([content],{type}); const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=filename; a.click(); URL.revokeObjectURL(a.href);
}

document.querySelectorAll('.nav-item').forEach(el=>el.addEventListener('click',()=>showView(el.dataset.view)));
$('selected-date').addEventListener('change',e=>{selected=e.target.value;loadRecord();});
$('month-prev').addEventListener('click',()=>{viewMonth.setMonth(viewMonth.getMonth()-1);loadMonth();});
$('month-next').addEventListener('click',()=>{viewMonth.setMonth(viewMonth.getMonth()+1);loadMonth();});
$('stats-month-prev').addEventListener('click',()=>{statsMonth.setMonth(statsMonth.getMonth()-1);loadStatsMonth();});
$('stats-month-next').addEventListener('click',()=>{statsMonth.setMonth(statsMonth.getMonth()+1);loadStatsMonth();});
$('record-form').addEventListener('submit',async e=>{
  e.preventDefault(); if ($('save-record').disabled) return; const overtimeHours=Number($('edit-overtime').value||0); const record={...(currentRecord||{}),day:selected,day_type:currentRecord?.day_type||'workday',start_time:$('edit-start').value||null,end_time:$('edit-end').value||null,overtime_minutes:Math.round(overtimeHours*2)*30,status:'人工修改',manual:true,note:$('edit-note').value};
  try{await invoke('save_record',{record});await loadRecord();await loadMonth();setToast('当日记录已保存');}catch(err){setToast(String(err),'error');}
});
['edit-start','edit-end','edit-overtime','edit-note'].forEach(id=>$(id).addEventListener('input',updateRecordFormDirtyState));
$('clear-record-modifications').addEventListener('click',async()=>{
  if (!currentRecord?.manual) return;
  if (!await confirmClearModifications(selected)) return;
  const button=$('clear-record-modifications'); button.disabled=true;
  try {
    await invoke('clear_record_modifications',{day:selected});
    await loadRecord();
    await loadMonth();
    setToast('已清除人工修改，记录已按事件和规则重新计算');
  } catch(error) { setToast(String(error),'error'); }
  finally { button.disabled=false; }
});
$('autostart').addEventListener('change',async e=>{try{await invoke('set_autostart',{enabled:e.target.checked});setToast(e.target.checked?'已启用开机自启':'已关闭开机自启');}catch(err){e.target.checked=!e.target.checked;setToast(String(err),'error');}});
$('theme-mode').addEventListener('change',async e=>{
  const mode = e.target.value;
  applyTheme(mode);
  try { await invoke('set_theme_mode',{mode}); }
  catch(err) { setToast(String(err),'error'); await loadSettings(); }
});
$('flexible-enabled').addEventListener('change',e=>{$('flexible-minutes').disabled=!e.target.checked;});
$('save-attendance-settings').addEventListener('click',async()=>{
  const button=$('save-attendance-settings');
  const workStart=$('work-start').value;
  const workEnd=$('work-end').value;
  if (!workStart || !workEnd) { setToast('请填写上班和下班时间','error'); return; }
  button.disabled=true;
  try {
    await invoke('save_attendance_settings',{
      workStart,
      workEnd,
      flexibleEnabled:$('flexible-enabled').checked,
      flexibleMinutes:Number($('flexible-minutes').value)
    });
    await loadRecord();
    await loadMonth();
    setToast('考勤时间已保存，自动记录已按新规则重算');
  } catch(error) { setToast(String(error),'error'); }
  finally { button.disabled=false; }
});
$('notify-at-end').addEventListener('change',saveNotificationSettings);
$('notify-first-unlock').addEventListener('change',saveNotificationSettings);
async function saveNotificationSettings() {
  try {
    await invoke('set_notification_settings',{
      notifyAtEnd:$('notify-at-end').checked,
      notifyFirstUnlock:$('notify-first-unlock').checked
    });
    setToast('通知设置已保存');
  } catch(error) {
    setToast(String(error),'error');
    await loadSettings();
  }
}
$('export-csv').addEventListener('click',async()=>{try{const csv=await invoke('export_csv',{year:statsMonth.getFullYear(),month:statsMonth.getMonth()+1});downloadFile(`考勤管理-${statsMonth.getFullYear()}-${pad(statsMonth.getMonth()+1)}.csv`,'\ufeff'+csv,'text/csv;charset=utf-8');}catch(e){setToast(String(e),'error');}});
$('backup-export').addEventListener('click',async()=>{try{const bytes=await invoke('export_backup');downloadFile(`考勤管理备份-${isoDate(new Date())}.sqlite3`,new Uint8Array(bytes),'application/vnd.sqlite3');setToast('完整数据库备份已下载到系统“下载”文件夹');}catch(e){setToast(String(e),'error');}});
$('backup-import').addEventListener('change',async e=>{const file=e.target.files?.[0];if(!file)return;try{if(!confirm(`导入“${file.name}”会覆盖当前所有本机考勤数据和设置，是否继续？`))return;const bytes=Array.from(new Uint8Array(await file.arrayBuffer()));await invoke('import_backup',{data:bytes});setToast('数据库备份已导入，应用将重新载入数据');await loadSettings();await loadRecord();await loadMonth();}catch(err){setToast(String(err),'error');}finally{e.target.value='';}});
$('intro-confirm').addEventListener('click',async()=>{
  try { await invoke('complete_intro'); $('intro-dialog').classList.add('hidden'); }
  catch (error) { setToast(String(error),'error'); }
});
$('check-updates').addEventListener('click',async()=>{
  const button=$('check-updates');
  button.disabled=true;
  try { await checkForUpdates(false); }
  finally { button.disabled=false; }
});
$('update-close').addEventListener('click',()=>$('update-dialog').classList.add('hidden'));
$('update-open').addEventListener('click',downloadUpdate);
$('update-fallback').addEventListener('click',async()=>{
  try { await invoke('open_release_page',{url:$('update-fallback').dataset.url}); }
  catch (error) { $('update-status').textContent=`无法打开 GitHub 页面：${String(error)}`; }
});
$('update-install').addEventListener('click',async()=>{
  try { await invoke('install_update',{installerPath:$('update-install').dataset.path}); }
  catch (error) { setToast(String(error),'error'); }
});
function renderDownloadProgress(event){
  const payload=event?.payload??event?.detail??event??{};
  const downloaded=Number.isFinite(Number(payload.downloaded))?Math.max(0,Number(payload.downloaded)):0;
  const total=Number.isFinite(Number(payload.total))?Math.max(0,Number(payload.total)):0;
  if (total>0) {
    $('update-progress').value=Math.min(100,downloaded/total*100);
    $('update-status').textContent=`正在下载更新：${Math.round(downloaded/total*100)}%（${(downloaded/1048576).toFixed(1)} / ${(total/1048576).toFixed(1)} MB）`;
  } else {
    $('update-progress').value=0;
    $('update-status').textContent=`正在下载更新：${(downloaded/1048576).toFixed(1)} MB`;
  }
}
window.addEventListener('DOMContentLoaded',async()=>{
  if (tauriListen) await tauriListen('update-download-progress', renderDownloadProgress);
  if (tauriListen) await tauriListen('window-focused', focusToday);
  if (tauriListen) await tauriListen('calendar-updated', async()=>{
    await loadSettings();
    await loadMonth();
    if (selected === isoDate(new Date())) await loadRecord();
  });
  if (tauriListen) await tauriListen('attendance-events-updated', async()=>{
    await loadRecord();
    await loadMonth();
  });
  setInterval(updateLiveOvertime, 1000);
  setInterval(checkForUpdatesDaily, 60 * 60 * 1000);
  $('selected-date').value=selected;
  if (!tauriInvoke) setToast('当前是界面预览模式；数据功能需要在 Tauri 桌面窗口中运行。','error');
  await loadRecord(); await loadMonth();
  const settings=await loadSettings();
  await loadMonth();
  $('app-version').textContent=`版本 ${settings?.version||APP_VERSION}`;
  if (settings?.intro_pending) $('intro-dialog').classList.remove('hidden');
  await checkForUpdatesDaily();
});

