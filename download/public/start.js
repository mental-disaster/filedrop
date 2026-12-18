function updateLink() {
  const token = location.hash.slice(1)
  history.replaceState(null, '', '/d/')
  const form = document.querySelector('form')
  const valid = /^[A-Za-z0-9_-]{43}$/.test(token)
  document.getElementById('note').textContent = valid
    ? '이 링크에는 사용 기한과 횟수 제한이 있어요.' : '전달받은 링크를 다시 열어 주세요.'
  form.elements.token.value = valid ? token : ''
  form.hidden = !valid
}
window.addEventListener('hashchange', updateLink)
updateLink()
