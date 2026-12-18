const $ = id => document.getElementById(id)
const GiB = 1024 ** 3
const date = at => new Date(at * 1000).toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const labels = {
  upload_started: '업로드 시작', upload_finished: '업로드 완료', upload_denied: '업로드 거부',
  upload_cancelled: '업로드 취소', upload_expired: '멈춘 업로드 정리',
  file_hashed: '해시 기록', file_expired: '파일 만료', file_deleted: '파일 삭제',
  admin_visit: '관리 화면 접속', admin_denied: '관리 요청 거부', download: '다운로드',
  code_issued: '코드 발급', code_revoked: '코드 폐기', lockdown: '긴급 차단',
  link_issued: '링크 발급', link_revoked: '링크 폐기', public_download: '공개 다운로드 완료', download_part: '공개 부분 전송',
  vpn_change: 'VPN 접속지 변경', anomaly: '이상 이벤트', started: '서비스 시작'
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
  const links = Map.groupBy(snapshot.links, link => link.file_id)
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
      if (snapshot.sharing && file.expires_at > snapshot.now) {
        actions.append(button('링크 발급', () => showLinkForm(file), 'primary compact'))
      }
    }
    const label = ready ? '삭제' : '업로드 취소'
    actions.append(button(label, () => remove('files/' + file.id, label, file.name + ' · 복구할 수 없어요.', label), 'compact danger'))
    row.append(node('span', ext, 'fileicon'), info, status, actions)
    if (links.has(file.id)) {
      const shares = node('div', null, 'shares')
      for (const link of links.get(file.id)) {
        const item = node('div', null, 'row')
        const detail = node('div')
        const title = '공유 링크 #' + link.id
        const available = Math.max(0, (link.max_uses + 1) * file.size - link.bytes)
        const status = link.active ? '전송 중' : '남은 전송량 ' + bytes(available).replace(' ', '\u00a0')
        detail.append(node('b', title + ' · ' + link.uses + ' / ' + link.max_uses + '회 완료'),
          node('small', date(link.expires_at) + ' 만료 · ' + status))
        item.append(detail, button('폐기', () => remove('links/' + link.id, title + ' 폐기',
          file.name + ' · 이 링크로 진행 중인 다운로드도 중단돼요.', '폐기')))
        shares.append(item)
      }
      row.append(shares)
    }
    list.append(row)
  }
}

function renderHost(host, warnings) {
  const { containers, daily } = host
  function collected(id, title, data, interval) {
    const note = !data.at ? '수집 기록 없음' : data.stale ? '수집 지연' : interval
    $(id).textContent = (data.at ? '마지막 수집 ' + date(data.at) + ' · ' : '') + note
    $(id).className = data.stale ? 'late' : ''
    if (data.stale) warnings.push(title + ' ' + note)
  }
  function metric(id, name, value, alert = false) {
    const line = node('div')
    line.append(node('dt', name), node('dd', value ?? '확인 실패', alert || value == null ? 'danger' : ''))
    $(id).append(line)
    if (alert || value == null) warnings.push(name + ' ' + (value ?? '확인 실패'))
  }
  for (const id of ['health', 'daily']) $(id).replaceChildren()
  collected('healthAt', '서버 상태', host, '1분 간격')
  collected('dailyAt', '일일 점검', daily, '매일 09시 KST')
  if (host.at) {
    if (containers) {
      metric('health', '가동 컨테이너', containers.running + ' / ' + containers.expected,
        containers.running !== containers.expected)
      metric('health', '자동 재시작 누적', containers.restarts + '회', containers.restarts > 0)
    } else metric('health', '컨테이너', null)
    for (const [name, used] of [['루트 디스크', host.root], ['파일 디스크', host.data]]) {
      metric('health', name, used == null ? null : used + '% 사용', used >= 90)
    }
    metric('health', '재부팅', !host.reboot ? null : host.reboot.pending
      ? '대기 ' + host.reboot.days + '일' : '필요 없음', host.reboot?.pending)
    metric('health', 'VPN 접속지 수집', host.peers ? '정상' : null)
    metric('health', '이력 DB 읽기', host.database ? '정상' : null)
  }
  if (daily.failed) warnings.push('일일 점검 실패')
  if (daily.at) {
    const { image, patches, oom } = daily
    metric('daily', '자동 보안 패치 · 24시간', patches
      ? '성공 ' + patches.installed + ' · 오류 ' + patches.failures : null, patches?.failures > 0)
    metric('daily', '메모리 부족 종료 · 24시간', oom == null ? null : oom + '회', oom > 0)
    metric('daily', '앱 이미지', !image ? null : image.pending ? '적용 대기 ' + image.days + '일' : '최신 설정', image?.pending)
    metric('daily', '이력 요약', daily.database ? '정상' : null)
  }
}

function renderState() {
  const { usage, limits, codes, certificates } = snapshot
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
  $('sharingStatus').textContent = snapshot.sharing
    ? '공개 다운로드 사용 중 · 유효한 링크 ' + snapshot.links.length + '개'
    : '공개 다운로드 꺼짐 · 서버에 다운로드 주소가 설정되지 않았어요.'
  $('certs').replaceChildren()
  const warnings = []
  for (const cert of certificates) {
    const name = '서버 인증서'
    const row = node('div', null, 'row sub')
    const remaining = cert.days > 0 ? cert.days + '일 남음' : '만료'
    row.append(node('b', name), node('span', date(cert.expires) + ' · ' + remaining, cert.level === 'urgent' ? 'danger' : 'muted'))
    if (cert.level !== 'normal') warnings.push((cert.level === 'urgent' ? '긴급 · ' : '') + name + ' ' + remaining)
    $('certs').append(row)
  }
  renderHost(snapshot.host, warnings)
  $('warningText').textContent = warnings.join(' · ')
  $('warn').hidden = !warnings.length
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
    $('issue').disabled = $('lock').disabled = true
    $('resultDialog').close()
    $('linkDialog').close()
    $('linkResult').close()
    $('sharingStatus').textContent = ''
    $('updated').textContent = '다시 연결하는 중'
    $('used').textContent = '—'
    $('meter').value = 0
    for (const id of ['amount','remaining','capacity','codeCount','fileCount','denied','certs']) $(id).replaceChildren()
    $('warn').hidden = true
    snapshot = null
    for (const id of ['codeList', 'list', 'history', 'healthAt', 'health', 'dailyAt', 'daily', 'warningText']) $(id).replaceChildren()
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
      const unknown = !row.device && row.ip && !row.type.startsWith('upload_') &&
        !['public_download', 'download_part'].includes(row.type)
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
      if (['link_issued', 'link_revoked', 'public_download', 'download_part'].includes(row.type)) {
        const d = row.detail
        lines['공유 링크'] = '#' + d.link
        if (d.expires) lines['링크 만료'] = date(d.expires)
        if (d.uses) lines['다운로드 한도'] = d.uses + '회'
        if (d.bytes != null) {
          lines['시작 위치'] = d.start + ' B'
          lines['전송량 차감'] = bytes(d.bytes)
          lines['요청 결과'] = d.finished ? '전송 완료' : '중단'
        }
      } else if (row.type !== 'code_issued' || !code) Object.assign(lines, row.detail)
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
function showLinkForm(file) {
  const form = $('linkForm')
  const { linkTTL, linkUses, maxLinkUses } = snapshot.limits
  form.dataset.file = file.id
  form.elements.ttl.value = Math.max(1, Math.floor(linkTTL / 60))
  form.elements.uses.value = linkUses
  form.elements.uses.max = maxLinkUses
  $('shareName').textContent = file.name
  const describe = () => {
    const count = Number(form.elements.uses.value)
    const budget = form.elements.uses.validity.valid ? ' · 총 전송량 한도 ' + bytes((count + 1) * file.size) : ''
    $('linkNote').textContent = '파일 만료 시각 ' + date(file.expires_at) + '까지만 유효해요.' + budget
  }
  form.elements.uses.oninput = describe
  describe()
  $('linkDialog').showModal()
}
$('linkForm').onsubmit = async event => {
  event.preventDefault()
  const form = event.currentTarget
  const submit = event.submitter
  submit.disabled = true
  try {
    const issued = await api('files/' + form.dataset.file + '/links', 'POST', {
      uses: Number(form.elements.uses.value), ttl: Number(form.elements.ttl.value) * 60
    })
    $('linkDialog').close()
    $('linkURL').value = issued.url
    $('linkExpiry').textContent = '링크 #' + issued.id + ' · ' + date(issued.expires) + ' 만료 · 최대 ' + issued.uses + '회'
    $('linkResult').showModal()
    await refresh()
  } catch { notify('링크를 만들 수 없어요. 파일 만료와 연결 상태를 확인하세요.') }
  finally { submit.disabled = false }
}
$('linkResult').onclose = () => { $('linkURL').value = '' }
$('linkURL').onfocus = () => $('linkURL').select()
$('copyLink').onclick = () => copy($('linkURL').value)
document.querySelectorAll('.close').forEach(el => { el.onclick = () => el.closest('dialog').close() })
$('lock').onclick = async () => {
  if (!await confirmAction('긴급 차단', '코드와 링크를 모두 폐기해요. 진행 중인 업로드를 삭제하고 공개 다운로드를 중단해요. 되돌릴 수 없어요.', '전체 차단')) return
  try {
    const result = await api('lockdown', 'POST')
    notify(`코드 ${result.revoked}개 · 링크 ${result.links}개 폐기 · 업로드 ${result.cancelled}개 취소` + (result.failed ? ' · 일부 취소 실패' : ''))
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
window.addEventListener('hashchange', navigate)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
navigate()
refresh()
setInterval(() => { if (!document.hidden && !document.querySelector('dialog[open]')) refresh() }, 5000)
