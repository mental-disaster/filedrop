const $ = id => document.getElementById(id)
const GiB = 1024 ** 3
const date = at => new Date(at * 1000).toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const labels = {
  upload_started: '업로드 시작', upload_finished: '업로드 완료', upload_denied: '업로드 거부',
  upload_cancelled: '업로드 취소', upload_expired: '멈춘 업로드 정리',
  file_hashed: '해시 기록', file_expired: '파일 만료', file_deleted: '파일 삭제',
  admin_visit: '관리 화면 접속', admin_denied: '관리 요청 거부', download: '다운로드',
  code_issued: '코드 발급', code_revoked: '코드 폐기', lockdown: '긴급 차단',
  push_subscribed: '알림 등록', push_unsubscribed: '알림 해지', push_expired: '알림 만료',
  push_test: '시험 알림 요청', vpn_change: 'VPN 접속지 변경', anomaly: '이상 이벤트', started: '서비스 시작'
}
let snapshot, filter = 'all', before = null, toastTimer, stateRequest, eventsRequest
const bytes = size => {
  const index = Math.max(0, Math.min(3, Math.floor(Math.log(size || 1) / Math.log(1024))))
  return Number((size / 1024 ** index).toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][index]
}
function node(tag, text, cls) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (cls) el.className = cls
  return el
}
function button(label, action, cls = 'secondary compact') {
  const el = node('button', label, cls)
  el.type = 'button'
  el.onclick = action
  return el
}
function notify(message) {
  clearTimeout(toastTimer)
  const parent = document.querySelector('dialog[open]') || document.body
  parent.append($('toast'))
  $('toast').textContent = message
  $('toast').hidden = false
  toastTimer = setTimeout(() => { $('toast').hidden = true }, 3400)
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); notify('복사했어요.') }
  catch { notify('길게 눌러 직접 복사해 주세요.') }
}
async function api(path, method = 'GET', data) {
  const res = await fetch('/api/' + path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(8500),
    headers: data ? { 'Content-Type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined
  })
  if (!res.ok) throw Error(String(res.status))
  if (res.status !== 204) return res.json()
}
function confirmAction(title, message, label) {
  const dialog = $('confirmDialog')
  $('confirmTitle').textContent = title
  $('confirmText').textContent = message
  $('confirmAction').textContent = label
  dialog.returnValue = 'no'
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }))
}
async function remove(path, title, detail, label) {
  if (!await confirmAction(title, detail, label)) return
  try { await api(path, 'DELETE'); notify('처리했어요.'); await refresh() }
  catch { notify('처리하지 못했어요. 연결과 상태를 확인해 주세요.') }
}

function renderFiles() {
  const list = $('list')
  const open = new Set([...list.querySelectorAll('details[open]')].map(el => el.dataset.id))
  list.replaceChildren()
  const files = snapshot.files.filter(f => filter === 'all' || f.status === filter)
  $('fileCount').textContent = files.length
  if (!files.length) {
    const empty = node('div', null, 'empty')
    const icon = node('img')
    icon.src = '/icon.svg'
    icon.alt = ''
    empty.append(icon, node('strong', filter === 'all' ? '받은 파일이 없어요' : '해당하는 파일이 없어요'),
      filter === 'all' ? '코드를 발급하고 보낼 기기에서 업로드하세요.' : '다른 상태의 파일을 확인해 보세요.')
    list.append(empty)
  }
  for (const file of files) {
    const ready = file.status === 'ready'
    const row = node('div', null, 'file')
    const ext = file.name.match(/\.([A-Za-z0-9]{1,5})$/)?.[1]?.toUpperCase() || 'FILE'
    const info = node('div')
    info.append(node('b', file.name, 'name'), node('small', bytes(file.size) + ' · ' + date(file.created_at)))
    if (!ready) {
      const progress = node('progress')
      progress.setAttribute('aria-label', file.name + ' 전송률')
      progress.max = file.size
      progress.value = file.progress
      info.append(progress)
    } else if (file.sha256) {
      const details = node('details')
      details.dataset.id = file.id
      details.open = open.has(file.id)
      details.append(node('summary', 'SHA-256'), button(file.sha256, () => copy(file.sha256), 'hash'))
      info.append(details)
    } else info.append(node('small', 'SHA-256 계산 중'))
    const status = node('div', null, 'status')
    status.append(node('span', ready ? '완료' : '전송 중', ready ? 'badge' : 'badge pending'),
      node('small', ready ? date(file.expires_at) + ' 만료' : Math.floor(100 * file.progress / file.size) + '%'))
    const actions = node('div', null, 'buttons')
    if (ready) {
      const link = node('a', '다운로드', 'button secondary compact')
      link.href = '/api/files/' + file.id + '/download'
      link.download = file.name
      actions.append(link)
    }
    const label = ready ? '삭제' : '업로드 취소'
    actions.append(button(label, () => remove('files/' + file.id, label, file.name + ' · 복구할 수 없어요.', label), 'compact danger'))
    row.append(node('span', ext, 'fileicon'), info, status, actions)
    list.append(row)
  }
}

function renderState() {
  const { usage, limits, codes, certificates, subscriptions } = snapshot
  $('used').textContent = bytes(usage.bytes)
  $('capacity').textContent = '/ ' + bytes(limits.maxBytes)
  $('amount').textContent = '파일 ' + usage.files + ' / ' + limits.maxFiles
  $('remaining').textContent = bytes(Math.max(0, limits.maxBytes - usage.bytes)) + ' 남음'
  $('meter').max = limits.maxBytes
  $('meter').value = usage.bytes
  $('codeCount').textContent = codes.length
  $('codeList').replaceChildren()
  if (!codes.length) $('codeList').append(node('div', '지금 사용할 수 있는 코드가 없어요.', 'empty'))
  for (const code of codes) {
    const row = node('div', null, 'row code')
    const main = node('div')
    const label = '#' + code.id + (code.label ? ' · ' + code.label : '')
    const usage = node('small', `${code.used_files}/${code.max_files}개 · ${bytes(code.used_bytes)}/${bytes(code.max_bytes)} `)
    usage.append(node('span', date(code.expires_at) + ' 만료'))
    main.append(node('b', label), usage)
    row.append(main, button('폐기', () => remove('codes/' + code.id, '코드 폐기', label + ' · 이미 시작한 업로드는 계속돼요.', '폐기')))
    $('codeList').append(row)
  }
  $('denied').textContent = '지난 24시간 코드 오류 ' + snapshot.errors + '건'
  $('certs').replaceChildren()
  const warnings = []
  for (const cert of certificates) {
    const name = cert.name === 'ca' ? '개인 CA' : '서버 인증서'
    const row = node('div', null, 'row sub')
    const remaining = cert.days > 0 ? cert.days + '일 남음' : '만료'
    row.append(node('b', name), node('span', date(cert.expires) + ' · ' + remaining, cert.level === 'urgent' ? 'danger' : 'muted'))
    if (cert.level !== 'normal') warnings.push((cert.level === 'urgent' ? '긴급 · ' : '') + name + ' ' + remaining)
    $('certs').append(row)
  }
  $('warn').textContent = warnings.join(' / ')
  $('warn').hidden = !warnings.length
  $('subscriptions').replaceChildren()
  for (const sub of subscriptions) {
    const row = node('div', null, 'row sub')
    const desc = node('div')
    const result = sub.result
    desc.append(node('b', sub.device || '목록에 없는 기기'),
      node('small', result ? date(result.at) + (result.status >= 200 && result.status < 300
        ? ' 전송 성공' : ' 전송 실패 (' + result.status + ')') : '등록 ' + date(sub.created_at)))
    row.append(desc, button('해지', () => unsubscribe(sub)))
    $('subscriptions').append(row)
  }
  const supported = 'PushManager' in window && 'serviceWorker' in navigator && 'Notification' in window
  $('subscribe').disabled = !supported || !snapshot.publicKey
  $('support').textContent = !supported ? '이 브라우저는 웹 푸시를 지원하지 않아요.' : !snapshot.publicKey
    ? '서버 알림 키가 아직 설정되지 않았어요.' : '매일 요약과 이상 징후 알림을 받아요.'
  $('testPush').disabled = !subscriptions.length
  $('issue').disabled = false
  $('lock').disabled = false
  $('updated').textContent = '최근 확인 ' + new Date().toLocaleTimeString('ko-KR')
  renderFiles()
}

async function refresh() {
  const current = stateRequest = Symbol()
  try {
    const state = await api('state')
    if (current !== stateRequest) return
    const changed = JSON.stringify({ ...state, now: null }) !== JSON.stringify({ ...snapshot, now: null })
    snapshot = state
    if (changed) renderState()
    $('updated').textContent = '최근 확인 ' + new Date().toLocaleTimeString('ko-KR')
    $('network').textContent = 'VPN 연결됨'
    $('network').className = 'ok'
    $('offline').hidden = true
  } catch (error) {
    if (current !== stateRequest) return
    $('network').textContent = '연결 끊김'
    $('network').className = ''
    $('offline').hidden = false
    $('offline').textContent = /^\d+$/.test(error.message)
      ? '관리 서버가 요청을 처리하지 못했어요. HTTP ' + error.message : 'VPN에 연결되지 않음. WireGuard 연결을 확인해 주세요.'
    $('issue').disabled = $('lock').disabled = $('subscribe').disabled = $('testPush').disabled = true
    $('resultDialog').close()
    $('updated').textContent = '다시 연결하는 중'
    $('used').textContent = '—'
    $('meter').value = 0
    for (const id of ['amount','remaining','capacity','codeCount','fileCount','denied','certs']) $(id).replaceChildren()
    $('warn').hidden = true
    snapshot = null
    for (const id of ['codeList', 'list', 'subscriptions', 'history']) $(id).replaceChildren()
  }
}

async function events(append = false) {
  const current = eventsRequest = Symbol()
  const query = new URLSearchParams({ type: $('kind').value })
  if (append && before) query.set('before', before)
  try {
    const data = await api('events?' + query)
    if (eventsRequest !== current) return
    if (!append) $('history').replaceChildren()
    for (const row of data.rows) {
      const unknown = !row.device && row.ip && !row.type.startsWith('upload_')
      const alert = row.detail?.first || unknown || ['anomaly', 'admin_denied'].includes(row.type)
      const item = node('details', null, alert ? 'alert' : '')
      const summary = node('summary', labels[row.type] || row.type)
      const actor = row.device || (unknown ? '목록에 없는 기기' : row.ip)
      summary.append(node('small', [date(row.at), actor, row.name, row.detail?.first ? '처음 보는 접속지' : ''].filter(Boolean).join(' · ')))
      const lines = { '기기':row.device, IP:row.ip, '국가':row.country, '브라우저':row.agent, '요청 ID':row.ray,
        '파일 ID':row.file_id, '이름':row.name, '용량':row.size != null ? bytes(row.size) : null, '형식':row.mime,
        'SHA-256':row.sha256, '코드 번호':row.code_id }
      const code = row.code_info
      if (code) Object.assign(lines, {
        '코드 메모':code.label, '발급 기기':code.device, '발급 시각':date(code.created_at),
        '만료 시각':date(code.expires_at), '코드 한도':code.max_files + '개 · ' + bytes(code.max_bytes)
      })
      if (row.type !== 'code_issued' || !code) Object.assign(lines, row.detail)
      const details = Object.entries(lines).filter(([, v]) => v != null && v !== '').map(([k,v]) => k + '  ' + v).join('\n')
      item.append(summary, node('div', details || '추가 정보 없음', 'details'))
      $('history').append(item)
    }
    before = data.next
    $('more').hidden = !before
    if (!$('history').childElementCount) $('history').append(node('div', '기록이 없어요.', 'empty'))
  } catch { notify('이력을 불러오지 못했어요.') }
}

$('issue').onclick = () => {
  const fields = $('issueForm').elements
  const limits = snapshot.limits
  fields.label.value = ''
  fields.files.value = limits.codeFiles
  fields.files.max = limits.maxFiles
  fields.size.value = limits.codeBytes / GiB
  fields.size.max = limits.maxBytes / GiB
  fields.ttl.value = limits.codeTTL / 60
  $('issueNote').textContent = '파일 하나당 최대 ' + bytes(limits.maxFile) + ' · 시작한 전송은 코드가 만료돼도 계속돼요.'
  $('issueDialog').showModal()
}
$('issueForm').onsubmit = async event => {
  event.preventDefault()
  const fields = new FormData(event.currentTarget)
  const submit = event.submitter
  submit.disabled = true
  try {
    const issued = await api('codes', 'POST', {
      label:fields.get('label'), files:Number(fields.get('files')), bytes:Math.round(fields.get('size') * GiB),
      ttl:Number(fields.get('ttl')) * 60
    })
    $('issueDialog').close()
    $('secret').textContent = issued.code
    $('expiry').textContent = date(issued.expires) + '까지 사용할 수 있어요.'
    $('resultDialog').showModal()
    await refresh()
  } catch { notify('코드 발급에 실패했어요. 한도와 연결을 확인하세요.') }
  finally { submit.disabled = false }
}
$('resultDialog').onclose = () => { $('secret').textContent = '' }
$('copyCode').onclick = () => copy($('secret').textContent)
document.querySelectorAll('.close').forEach(el => { el.onclick = () => el.closest('dialog').close() })
$('lock').onclick = async () => {
  if (!await confirmAction('긴급 차단', '모든 코드를 폐기하고 전송 중인 파일을 삭제해요. 이 작업은 되돌릴 수 없어요.', '전체 차단')) return
  try {
    const result = await api('lockdown', 'POST')
    notify(`코드 ${result.revoked}개 폐기 · 업로드 ${result.cancelled}개 취소` + (result.failed ? ' · 일부 취소 실패' : ''))
    await refresh()
  } catch { notify('긴급 차단에 실패했어요. 서버를 확인해 주세요.') }
}
for (const btn of document.querySelectorAll('[data-filter]')) {
  btn.onclick = () => {
    filter = btn.dataset.filter
    document.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed', b === btn))
    if (snapshot) renderFiles()
  }
}
$('subscribe').onclick = async () => {
  try {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') return notify('브라우저에서 알림을 허용해 주세요.')
    const reg = await navigator.serviceWorker.ready
    const sub = await reg.pushManager.subscribe({ userVisibleOnly:true, applicationServerKey:snapshot.publicKey })
    const data = sub.toJSON()
    const { id } = await api('push/subscriptions', 'POST', { endpoint:data.endpoint, ...data.keys })
    localStorage.setItem('filedrop-push-id', String(id))
    notify('알림을 등록했어요.')
    await refresh()
  } catch { notify('알림을 등록하지 못했어요. 브라우저 권한과 연결을 확인하세요.') }
}
async function unsubscribe(sub) {
  if (!await confirmAction('알림 해지', (sub.device || '이 기기') + '의 알림을 중단해요.', '해지')) return
  try {
    await api('push/subscriptions/' + sub.id, 'DELETE')
    if (localStorage.getItem('filedrop-push-id') === String(sub.id)) {
      const reg = await navigator.serviceWorker.ready
      const active = await reg.pushManager.getSubscription()
      await active?.unsubscribe()
      localStorage.removeItem('filedrop-push-id')
    }
    await refresh()
  } catch { notify('해지 결과를 확인해 주세요.') }
}
$('testPush').onclick = async () => {
  try { await api('push/test', 'POST'); notify('시험 알림을 요청했어요. 전송까지 약 1분 걸려요.') }
  catch { notify('시험 알림을 요청하지 못했어요.') }
}
for (const [key, label] of Object.entries(labels)) $('kind').add(new Option(label, key))
$('kind').onchange = () => events()
$('more').onclick = () => events(true)
function navigate() {
  const view = ['events', 'settings'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'files'
  document.querySelectorAll('.view').forEach(el => { el.hidden = el.id !== view })
  document.querySelectorAll('nav a').forEach(link => {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  })
  if (view === 'events') events()
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => notify('오프라인 화면을 준비하지 못했어요.'))
window.addEventListener('hashchange', navigate)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
navigate()
refresh()
setInterval(() => { if (!document.hidden && !document.querySelector('dialog[open]')) refresh() }, 5000)
