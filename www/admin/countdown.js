window.addEventListener('load', function () {
  let changer
  async function refresh () {
    let html
    try {
      html = await fetch(location.href, { cache: 'no-store' }).then(r => r.ok ? r.text() : Promise.reject(r.status))
    } catch (e) {
      return console.error('could not refresh countdown', e)
    }
    clearInterval(changer)
    document.body.innerHTML = html
    document.querySelector('h3').innerText = new Date().toLocaleTimeString().split(':').slice(0, 2).join(':')
    const picks = document.querySelectorAll('ul li')
    picks.forEach(itm => { itm.innerText = `🎉 ${itm.innerText} completed an order! 🎉` })
    if (!picks.length) return
    let activeIndex = 0
    picks[0].classList.add('active')
    changer = setInterval(() => {
      activeIndex = (activeIndex + 1) % picks.length
      picks.forEach((itm, i) => itm.classList.toggle('active', i === activeIndex))
    }, 30 * 1000 / picks.length)
  }
  refresh()
  setInterval(refresh, 30 * 1000)
})
