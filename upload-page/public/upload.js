const $ = id => document.getElementById(id)
const queue = []
const endpoint = new URL('/files/', location.origin).href
let active = null
const code = () => $('code').value.toUpperCase().replace(/[-\s]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
const validCode = () => /^[0-9A-HJKMNP-TV-Z]{8}$/.test(code())
const size = n => n < 1024 ? n + ' B' : n < 1048576 ? (n/1024).toFixed(1) + ' KiB' :
  n < 1073741824 ? (n/1048576).toFixed(1) + ' MiB' : (n/1073741824).toFixed(2) + ' GiB'
const node = (tag, text, cls) => {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (cls) el.className = cls
  return el
}

function message(text, ok = false) {
  $('notice').textContent = text
  $('notice').className = ok ? 'good' : ''
}

function update() {
  const next = queue.find(item => !item.done)
  const count = queue.filter(item => item.done).length
  $('summary').textContent = `파일 ${queue.length}개 · ${count}개 완료`
  $('drop').classList.toggle('small', !!queue.length)
  $('queue').hidden = !queue.length
  $('clear').disabled = !!active
  $('code').disabled = !!active
  $('start').disabled = !!active || !next || (!validCode() && !next.resume && !next.upload?.url)
  $('start').textContent = active ? '전송 중' : !next && queue.length ? '전송 완료' :
    next?.resume || next?.upload?.url ? '이어서 전송' : '전송 시작'
  for (const item of queue) {
    item.action.hidden = item.done
    item.action.textContent = item === active ? '일시정지' : '목록에서 빼기'
  }
}

function validURL(value) {
  try {
    const url = new URL(value, location.origin)
    return url.origin === location.origin && /^\/files\/[a-f0-9]{32}$/.test(url.pathname) &&
      !url.hash && !url.search && !url.username && !url.password
  } catch { return false }
}

function makeUpload(item) {
  const file = item.file
  return new tus.Upload(file, {
    endpoint, chunkSize: 16 * 1024 * 1024, uploadDataDuringCreation: false,
    metadata: { filename: file.name, filetype: file.type || 'application/octet-stream' },
    retryDelays: [0, 1500, 4000, 10000, 20000],
    removeFingerprintOnSuccess: true,
    onBeforeRequest(req) {
      if (req.getMethod() === 'POST') {
        if (req.getURL() !== endpoint || !validCode()) throw Error('invalid creation')
        req.setHeader('X-Upload-Code', code())
      } else if (!validURL(req.getURL())) throw Error('invalid destination')
    },
    onProgress(sent, total) {
      if (active !== item) return
      item.bar.value = sent
      item.status.textContent = `${size(sent)} / ${size(total)} · ${Math.floor(sent*100/total)}%`
    },
    onShouldRetry(error) {
      const status = error.originalResponse?.getStatus()
      if (status === 507 || (status >= 400 && status < 500 && ![409,423,429].includes(status))) return false
      item.status.textContent = '잠시 후 다시 연결할게요.'
      return true
    },
    onError(error) {
      if (active !== item) return
      active = null
      const status = error.originalResponse?.getStatus()
      const reason = {
        400:'파일 이름을 확인하세요.', 403:'코드가 올바르지 않거나 만료됐어요.',
        413:'파일 수나 용량이 한도를 넘었어요.', 507:'받는 쪽의 저장 공간이 부족해요.'
      }[status] || '전송하지 못했어요. 연결을 확인하고 다시 시도하세요.'
      item.status.textContent = '전송 중단'
      message(reason)
      if (!item.upload.url) item.resume = false
      update()
    },
    onSuccess() {
      if (active !== item) return
      item.done = true
      item.bar.value = file.size
      item.status.textContent = size(file.size) + ' · 전송 완료'
      item.upload = null
      active = null
      if (queue.every(other => other.done)) {
        $('code').value = ''
        message('모든 파일을 보냈어요.', true)
        update()
      } else start()
    }
  })
}

function start() {
  const item = queue.find(item => !item.done)
  if (active || !item || item.searching) return
  if (!validCode() && !item.resume && !item.upload.url) {
    message('8자리 업로드 코드를 입력하세요.')
    update()
    return
  }
  active = item
  message('')
  update()
  item.status.textContent = '연결 중'
  item.upload.start()
}

async function addFiles(files) {
  message('')
  for (const file of files) {
    if (file.size === 0) { message('빈 파일은 보낼 수 없어요.'); continue }
    if (queue.some(i => !i.done && i.file.name === file.name && i.file.size === file.size &&
        i.file.lastModified === file.lastModified)) continue
    const row = node('li')
    const title = node('div', null, 'line')
    const action = node('button', '목록에서 빼기', 'quiet')
    const status = node('small', size(file.size) + ' · 대기 중')
    const bar = node('progress')
    bar.value = 0
    bar.max = file.size
    bar.setAttribute('aria-label', file.name)
    title.append(node('b', file.name), action)
    row.append(title, bar, status)
    $('items').append(row)
    const item = { file, row, bar, action, status, searching:true }
    item.upload = makeUpload(item)
    queue.push(item)
    action.onclick = async () => {
      if (active === item) {
        action.disabled = true
        await item.upload.abort()
        action.disabled = false
        if (active !== item) return
        active = null
        status.textContent = '일시정지 · ' + size(bar.value) + ' / ' + size(file.size)
      } else {
        queue.splice(queue.indexOf(item), 1)
        row.remove()
      }
      update()
    }
    try {
      const previous = (await item.upload.findPreviousUploads()).find(entry =>
        validURL(entry.uploadUrl) && entry.size === file.size && Date.now() - Date.parse(entry.creationTime) < 6*3600000)
      if (previous) {
        item.upload.resumeFromPreviousUpload(previous)
        item.resume = true
        status.textContent = size(file.size) + ' · 이전 업로드에서 이어 보내기'
      }
    } catch {}
    item.searching = false
    update()
  }
}

$('start').onclick = start
$('code').oninput = () => {
  const value = code()
  if (value.length === 8) $('code').value = value.slice(0,4) + '-' + value.slice(4)
  message('')
  update()
}
$('choose').onclick = () => $('picker').click()
$('picker').onchange = () => {
  addFiles([...$('picker').files])
  $('picker').value = ''
}
for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  $('drop').addEventListener(type, event => {
    event.preventDefault()
    $('drop').classList.toggle('over', type === 'dragover' || type === 'dragenter')
    if (type === 'drop') addFiles([...event.dataTransfer.files])
  })
}
$('clear').onclick = () => {
  if (active) return
  queue.length = 0
  $('items').replaceChildren()
  $('code').value = ''
  message('')
  update()
}
window.addEventListener('beforeunload', event => {
  if (!active) return
  event.preventDefault()
  event.returnValue = true
})
