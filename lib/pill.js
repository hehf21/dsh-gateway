/**
 * 注入到桌面端界面的脚本正文（宿主经 webserver/index-inject 注入）：
 * - EPOCH_SCRIPT：代次守望，上游换代就整页重载；
 * - PILL_SCRIPT：可拖动面板（本机/网关切换、主机信息、收藏的上游）。
 *
 * 这是注入脚本的唯一真源。原 tools/pill-script.js 的第二份拷贝已删除。
 */

/**
 * [pdf-polyfill-20261226] DSH 0.4.0-alpha.2 的 documentpreview 带的是
 * pdfjs-dist 6.3.289，其 EventBus/PDFViewer 直接调用 Map/Set 的
 * getOrInsertComputed 与 getOrInsert（TC39 upsert 提案，Chromium 至今未实现，
 * Edge 141 实测 typeof 均为 undefined）。缺了它 PDF 预览槽位整段崩：
 * `TypeError: this[#listeners].getOrInsertComputed is not a function`，
 * 而 Markdown 预览不走 pdf.js，所以表现为「md 能看、pdf 不能看」。
 * 这段脚本在任何懒加载 chunk 之前把四个方法补上，语义按提案草案：
 * getOrInsertComputed 惰性求值、getOrInsert 直接取值；Set 版返回成员本身。
 */
export const POLYFILL_SCRIPT = String.raw`(function () {
  if (globalThis.__DSH_UPSERT_POLYFILL__) return
  globalThis.__DSH_UPSERT_POLYFILL__ = true
  function def(proto, name, value) {
    if (typeof proto[name] === 'function') return
    try { Object.defineProperty(proto, name, { configurable: true, writable: true, value: value }) } catch (error) { /* 冻结的原型：放弃 */ }
  }
  def(Map.prototype, 'getOrInsertComputed', function (key, createFn) {
    if (typeof createFn !== 'function') throw new TypeError('createFn must be callable')
    if (!this.has(key)) this.set(key, createFn(key, this))
    return this.get(key)
  })
  def(Map.prototype, 'getOrInsert', function (key, value) {
    if (!this.has(key)) this.set(key, value)
    return this.get(key)
  })
  def(Set.prototype, 'getOrInsertComputed', function (key, createFn) {
    if (typeof createFn !== 'function') throw new TypeError('createFn must be callable')
    if (this.has(key)) return key
    var value = createFn(key, this)
    this.add(value)
    return value
  })
  def(Set.prototype, 'getOrInsert', function (key, value) {
    if (this.has(key)) return key
    this.add(value)
    return value
  })
  // 同族提案方法：pdf.js 6 在算文档指纹时对 Uint8Array 调 toHex/toBase64。
  if (typeof Uint8Array.prototype.toHex !== 'function') {
    try { Object.defineProperty(Uint8Array.prototype, 'toHex', { configurable: true, writable: true, value: function () {
      var out = ''
      for (var i = 0; i < this.length; i++) out += (this[i] < 16 ? '0' : '') + this[i].toString(16)
      return out
    } }) } catch (error) { /* 冻结原型 */ }
  }
  if (typeof Uint8Array.prototype.toBase64 !== 'function') {
    try { Object.defineProperty(Uint8Array.prototype, 'toBase64', { configurable: true, writable: true, value: function () {
      var bin = ''
      for (var i = 0; i < this.length; i++) bin += String.fromCharCode(this[i])
      return btoa(bin)
    } }) } catch (error) { /* 冻结原型 */ }
  }
  if (typeof Uint8Array.fromHex !== 'function') {
    try { Object.defineProperty(Uint8Array, 'fromHex', { configurable: true, writable: true, value: function (hex) {
      var len = hex.length >> 1, arr = new Uint8Array(len)
      for (var i = 0; i < len; i++) arr[i] = parseInt(hex.substr(i * 2, 2), 16)
      return arr
    } }) } catch (error) { /* 冻结构造器 */ }
  }
  if (typeof Uint8Array.fromBase64 !== 'function') {
    try { Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, writable: true, value: function (b64) {
      var bin = atob(b64), arr = new Uint8Array(bin.length)
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
      return arr
    } }) } catch (error) { /* 冻结构造器 */ }
  }
})()`

/**
 * 注入到界面的代次守望脚本。
 *
 * 页面手里的 bundle 清单属于"某一代"，服务端只认当代的 rev，过期一律 404；
 * 而插件页那个「重试本页面同步」重放的是内存里的旧清单，点了也白点。
 * 这里拿外壳自带的 `__DSH_BOOT__.rev` 去问 `/_gateway/epoch`，一旦上游换了代就
 * 整页重载——等价于替你按了一次 Ctrl+Shift+R。
 *
 * [fix-20261227] 代次比对在客户端环境下可能持续失配（本机 shell 与远端/缓存代次不同步、
 * 两端 DSH release 不同等）。原实现只要不一致就 `location.reload()`，页面重启后仍然
 * 不一致 → 无限刷新，界面完全不可用。现在加三道保险：
 *   1) 连续两次探测都不一致才算真换代（单次缓存过期/瞬时抖动不改判）；
 *   2) 同一标签页 60 秒内最多自动重载 2 次（记在 sessionStorage，跨 reload 生效）；
 *   3) 预算用尽后停掉自动重载（reloading=true 不再轮询），页面保持可用，控制台留
 *      `auto reload paused to avoid a loop` 诊断；用户可手动刷新或关掉 autoReloadEpoch。
 */
export const EPOCH_SCRIPT = String.raw`(function () {
  if (globalThis.__DSH_GATEWAY_EPOCH__) return
  globalThis.__DSH_GATEWAY_EPOCH__ = true
  var RELOAD_KEY = 'dsh-gateway-epoch-reloads'
  var WINDOW_MS = 60000
  var MAX_RELOADS = 2
  // boot 载荷可能比本脚本晚一行落地，所以每轮都重新读一次，读不到就再等。
  function bootRev() {
    try {
      var boot = window.__DSH_BOOT__
      return boot && boot.rev ? boot.rev : null
    } catch (error) { return null }
  }
  function recentReloads() {
    try {
      if (typeof sessionStorage === 'undefined') return []
      var list = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || '[]')
      if (!Array.isArray(list)) return []
      var now = Date.now()
      return list.filter(function (t) { return typeof t === 'number' && now - t >= 0 && now - t < WINDOW_MS })
    } catch (error) { return [] }
  }
  function noteReload(list) {
    try {
      if (typeof sessionStorage === 'undefined') return
      sessionStorage.setItem(RELOAD_KEY, JSON.stringify(list.concat([Date.now()])))
    } catch (error) { /* 隐私模式/存储被禁用：内存计数仍能挡住单页循环，跨 reload 靠这一条 */ }
  }
  var mine = bootRev()
  var reloading = false
  var strikes = 0
  function poll() {
    if (reloading) return
    if (!mine) { mine = bootRev(); if (!mine) return }
    fetch('/_gateway/epoch', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (response) { return response.ok ? response.json() : null })
      .then(function (data) {
        if (!data || !data.epoch) return
        if (data.epoch === mine) { strikes = 0; return }
        strikes += 1
        try { console.warn('[dsh-gateway] epoch mismatch (' + strikes + '/2): page ' + mine + ' vs host ' + data.epoch) } catch (error) { /* 忽略 */ }
        if (strikes < 2) return
        var done = recentReloads()
        if (done.length >= MAX_RELOADS) {
          reloading = true
          try { console.warn('[dsh-gateway] epoch mismatch persists after ' + done.length + ' reloads in 60s; auto reload paused to avoid a loop (page ' + mine + ', host ' + data.epoch + ')') } catch (error) { /* 忽略 */ }
          return
        }
        reloading = true
        noteReload(done)
        try { console.warn('[dsh-gateway] upstream generation ' + mine + ' -> ' + data.epoch + '; reloading') } catch (error) { /* 忽略 */ }
        location.reload()
      })
      .catch(function () { /* 网关暂时不可达：下一轮再说 */ })
  }
  setTimeout(poll, 4000)
  setInterval(poll, 10000)
})()`

/**
 * 注入到桌面端界面的小胶囊：右下角两个按钮，点了立刻切模式并刷新。
 *
 * 用注入而不是 client 插件，是因为网关模式下界面已经是远端那台的了，本机没有落点放按钮；
 * 而宿主插件贡献的 index 注入行会被桌面版放进 boot 载荷，两种模式下都会执行。
 */
export const PILL_SCRIPT = String.raw`(function () {
  if (globalThis.__DSH_GATEWAY_PILL__) return
  globalThis.__DSH_GATEWAY_PILL__ = true
  var BASE = 'font:12px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif'
  var PILL_KEY = 'dsh-gateway-pill-box'
  var PANEL_KEY = 'dsh-gateway-panel'
  var HOSTS_KEY = 'dsh-gateway-hosts'
  // 跨 reload 传递「两端版本不一致」的结论，见 switchTo 与 modeLine 两处。
  var WARN_KEY = 'dsh-gateway-version-warn'
  function read(key) {
    try {
      if (typeof localStorage === 'undefined') return null
      return JSON.parse(localStorage.getItem(key) || 'null')
    } catch (error) { return null }
  }
  function write(key, value) {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.setItem(key, JSON.stringify(value))
    } catch (error) { /* 隐私模式忽略 */ }
  }
  function jsonFetch(url, init) {
    return fetch(url, init).then(function (response) {
      return response.text().then(function (text) {
        if (!response.ok) throw new Error(text.trim() || ('HTTP ' + response.status))
        return text ? JSON.parse(text) : null
      })
    })
  }

  function mount(state) {
    var server = state.mode === 'server'
    var host = document.createElement('div')
    host.id = 'dsh-gateway-pill'
    // 固定在顶部，不再允许拖动。
    host.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;z-index:2147483000;' + BASE
    var root = host.attachShadow({ mode: 'open' })
    var pillBox = read(PILL_KEY)
    if (pillBox && pillBox.v !== 2) pillBox = { scale: pillBox.scale, v: 2 }
    if (pillBox) {
      if (typeof pillBox.left === 'number') { host.style.left = pillBox.left + 'px'; host.style.right = 'auto' }
      if (typeof pillBox.top === 'number') { host.style.top = pillBox.top + 'px'; host.style.bottom = 'auto' }
    }
    var collapsed = (read('dsh-gateway-collapsed') ?? false) === true
    root.innerHTML = buildMarkup(state, server)
    var wrapEl = null
    document.body.appendChild(host)

    var wrap = root.querySelector('.wrap')
    if (wrap) wrap.style.display = 'none'
    if (wrap) {
      wrap.style.cssText = 'display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;gap:4px;' +
        'padding:3px 4px;border-radius:999px;width:max-content;white-space:nowrap;position:relative;' +
        'transform-origin:right bottom;background:rgba(127,127,127,.12);' +
        'border:1px solid rgba(127,127,127,.28);box-shadow:0 2px 10px rgba(0,0,0,.18);color:CanvasText'
    }
    var applyScale = function (value) {
      if (wrap) wrap.style.transform = 'scale(' + value + ')'
    }
    if (pillBox && typeof pillBox.scale === 'number') applyScale(pillBox.scale)

    var handle = root.querySelector('.handle')
    if (handle) {
      handle.style.cssText = 'cursor:move;flex:none;opacity:.5;padding:0 3px;user-select:none;font-size:13px;line-height:16px'
      handle.addEventListener('mousedown', function (event) {
        event.preventDefault()
        event.stopPropagation()
        var rect = host.getBoundingClientRect()
        host.style.left = rect.left + 'px'
        host.style.top = rect.top + 'px'
        host.style.right = 'auto'
        var dx = event.clientX - rect.left
        var dy = event.clientY - rect.top
        var move = function (next) {
          host.style.left = Math.max(0, Math.min(window.innerWidth - 40, next.clientX - dx)) + 'px'
          host.style.top = Math.max(0, Math.min(window.innerHeight - 24, next.clientY - dy)) + 'px'
        }
        var up = function () {
          document.removeEventListener('mousemove', move)
          document.removeEventListener('mouseup', up)
          var now = host.getBoundingClientRect()
          var saved = read(PILL_KEY) || {}
          saved.left = now.left
          saved.top = now.top
          saved.v = 2
          write(PILL_KEY, saved)
        }
        document.addEventListener('mousemove', move)
        document.addEventListener('mouseup', up)
      })
    }
    var dot = root.querySelector('.dot')
    var setDot = function (color) {
      if (!dot) return
      dot.style.background = color
      dot.title = color === '#2ea043' ? '网关连接正常' : color === '#f85149' ? '连不上网关' : '本机模式'
    }
    if (dot) dot.style.cssText = 'width:7px;height:7px;border-radius:50%;flex:none;margin:0 4px 0 2px;transition:background .2s'
    setDot(server || state.target === 'gateway' ? '#d29922' : '#9aa4b2')
    wrapEl = root.querySelector('.wrap')
    var applyCollapsed = function (value) {
      collapsed = value
      write('dsh-gateway-collapsed', value)
      var kids = wrapEl !== null && typeof wrapEl.querySelectorAll === 'function'
        ? wrapEl.querySelectorAll(':scope > :not(.dot)')
        : []
      for (var c = 0; c < kids.length; c += 1) kids[c].style.display = value ? 'none' : ''
      if (wrapEl && wrapEl.style) wrapEl.style.paddingRight = value ? '0' : ''
    }
    if (dot && dot.style) dot.style.cursor = 'pointer'
    if (dot && typeof dot.addEventListener === 'function') {
      dot.addEventListener('click', function (event) { event.stopPropagation(); applyCollapsed(!collapsed) })
    }
    applyCollapsed(collapsed)
    var label = root.querySelector('.label-text')
    if (label) {
      label.style.cssText = 'flex:none;opacity:.85;margin:0 4px 0 0'
      if (server) label.textContent = '服务端 ' + (state.listen || '') + ' · ' + (state.clients || 0) + ' 连接'
    }
    var msEl = root.querySelector('.ms')
    if (msEl) msEl.style.cssText = 'font-variant-numeric:tabular-nums;opacity:.85;flex:none;margin:0 6px 0 2px;min-width:38px;text-align:right'

    var buttons = root.querySelectorAll('button')
    for (var index = 0; index < buttons.length; index += 1) {
      var button = buttons[index]
      if (button.className !== '' && button.className !== 'on') continue
      var active = button.className === 'on'
      button.style.cssText = 'border:0;border-radius:999px;padding:4px 10px;font:inherit;cursor:pointer;' +
        'flex:none;background:' + (active ? '#3b6ef6' : 'transparent') + ';' +
        'color:' + (active ? '#fff' : 'inherit') + ';opacity:' + (active ? '1' : '.62')
      button.addEventListener('click', function (event) {
        var target = event.currentTarget
        if (target.className === 'on') return
        for (var j = 0; j < buttons.length; j += 1) buttons[j].disabled = true
        jsonFetch('/_gateway/switch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: target.getAttribute('data-t') })
        }).then(function () { location.reload() }).catch(function () { location.reload() })
      })
    }

    var panel = root.querySelector('.panel')
    var gear = root.querySelector('.gear')
    if (panel) {
      if (gear) {
        gear.style.cssText = 'cursor:pointer;flex:none;opacity:.85;padding:3px 7px;user-select:none;' +
          'font-size:15px;line-height:16px;border-radius:999px'
        gear.addEventListener('mouseenter', function () { gear.style.background = 'rgba(127,127,127,.18)' })
        gear.addEventListener('mouseleave', function () { gear.style.background = 'transparent' })
      }
      panel.style.cssText = 'position:fixed;right:14px;bottom:58px;width:320px;min-width:260px;min-height:180px;' +
        'padding:10px 12px;border-radius:12px;background:Canvas;border:1px solid rgba(127,127,127,.35);' +
        'box-shadow:0 8px 28px rgba(0,0,0,.28);color:CanvasText;z-index:2147483001;text-align:left;' +
        'resize:both;overflow:auto;max-height:calc(100vh - 120px)'
      panel.style.display = 'none'
      stylePanel(panel)
      var savedPanel = read(PANEL_KEY)
      if (savedPanel && savedPanel.v !== 2) savedPanel = null
      if (savedPanel) {
        if (typeof savedPanel.left === 'number') { panel.style.left = savedPanel.left + 'px'; panel.style.right = 'auto' }
        if (typeof savedPanel.top === 'number') { panel.style.top = savedPanel.top + 'px'; panel.style.bottom = 'auto' }
        if (typeof savedPanel.width === 'number') panel.style.width = savedPanel.width + 'px'
        if (typeof savedPanel.height === 'number') panel.style.height = savedPanel.height + 'px'
      }
      var justDragged = false
      var open = function (visible) {
        panel.style.display = visible ? 'block' : 'none'
        if (!visible) return
        var rect = panel.getBoundingClientRect()
        var width = Math.min(Math.max(rect.width || 320, 240), window.innerWidth - 24)
        var left = savedPanel && typeof savedPanel.left === 'number' ? savedPanel.left : window.innerWidth - width - 16
        var top = savedPanel && typeof savedPanel.top === 'number' ? savedPanel.top : 96
        left = Math.max(8, Math.min(window.innerWidth - width - 8, left))
        top = Math.max(8, Math.min(window.innerHeight - 80, top))
        panel.style.width = width + 'px'
        if (savedPanel && typeof savedPanel.height === 'number') {
          panel.style.height = Math.min(Math.max(savedPanel.height, 160), window.innerHeight - 120) + 'px'
        }
        panel.style.left = left + 'px'
        panel.style.top = top + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
      }
      if (gear) {
        gear.addEventListener('click', function (event) {
          event.stopPropagation()
          open(panel.style.display === 'none')
        })
      }
      // 供侧栏入口（client.js）调用。
      globalThis.__DSH_GATEWAY_OPEN__ = function () { open(true) }
      var closeButton = panel.querySelector('.close')
      if (closeButton) {
        closeButton.style.cssText = 'position:absolute;top:6px;right:8px;cursor:pointer;opacity:.6;' +
          'font-size:14px;line-height:1;padding:2px 5px;border-radius:6px'
        closeButton.addEventListener('mouseenter', function () { closeButton.style.background = 'rgba(127,127,127,.18)' })
        closeButton.addEventListener('mouseleave', function () { closeButton.style.background = 'transparent' })
        closeButton.addEventListener('click', function (event) {
          event.stopPropagation()
          open(false)
        })
      }
      installPanelDrag(panel, function () {
        var rect = panel.getBoundingClientRect()
        write(PANEL_KEY, { left: rect.left, top: rect.top, width: rect.width, height: rect.height, v: 2 })
        savedPanel = true
      }, function () { justDragged = true })
      if (typeof ResizeObserver === 'function') {
        var resizeTimer = 0
        var observer = new ResizeObserver(function () {
          clearTimeout(resizeTimer)
          resizeTimer = setTimeout(function () {
            var rect = panel.getBoundingClientRect()
            write(PANEL_KEY, { left: rect.left, top: rect.top, width: rect.width, height: rect.height, v: 2 })
            savedPanel = true
          }, 300)
        })
        observer.observe(panel)
      }
      document.addEventListener('click', function (event) {
        if (panel.style.display === 'none') return
        if (justDragged) { justDragged = false; return }
        var path = typeof event.composedPath === 'function' ? event.composedPath() : []
        if (path.indexOf(host) === -1) open(false)
      }, true)
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') open(false)
      }, true)
      if (server) wireServerPanel(panel, state)
      else wireClientPanel(panel, state, applyScale, pillBox)
    }

    document.addEventListener('keydown', function (event) {
      if (event.ctrlKey && event.shiftKey && (event.key === 'G' || event.key === 'g')) {
        event.preventDefault()
        var opener = globalThis.__DSH_GATEWAY_OPEN__
        if (typeof opener === 'function') opener()
      }
    }, true)
    if (server) {
      pollServer(root, state, function (ok) { setDot(ok ? '#2ea043' : '#f85149') })
      return
    }
  }

  function buildMarkup(state, server) {
    var head = '<div class="wrap"><span class="handle" title="拖动">⠿</span><span class="dot"></span>'
    var body = server
      ? '<span class="label-text"></span>'
      : '<button data-t="local" class="' + (state.target === 'local' ? 'on' : '') + '">本机</button>' +
        '<button data-t="gateway" class="' + (state.target === 'gateway' ? 'on' : '') + '">网关</button>' +
        '<span class="ms">' + (state.target === 'gateway' ? '…' : '') + '</span>'
    var tail = '<span class="gear" title="网关设置">⚙</span></div>'
    var panel = server
      ? '<div class="panel" hidden><div class="title">网关（服务端）</div><span class="close" title="关闭">✕</span>' +
        '<label class="label">主令牌</label>' +
        '<input class="token-read" readonly>' +
        '<div class="row"><button class="copy">复制令牌</button><button class="rotate">换新主令牌</button></div>' +
        '<label class="label">新建设备令牌</label>' +
        '<input class="device-name" placeholder="设备名，例如 办公室电脑">' +
        '<div class="row"><button class="add-device">生成</button><span class="msg"></span></div>' +
        '<label class="label">已授权设备</label><div class="devices"></div>' +
        '</div>'
      : '<div class="panel" hidden><div class="title">网关设置</div><span class="close" title="关闭">✕</span>' +
        '<div class="mode-line"></div>' +
        '<div class="row"><button class="to-local">本机</button><button class="to-gateway">网关</button></div>' +
        '<label class="label">本机网关（给别的电脑用）</label>' +
        '<div class="host-info"></div>' +
        '<label class="label">上游地址（连到哪台）</label>' +
        '<input class="upstream" spellcheck="false" placeholder="https://dsh.example.com 或 http://10.0.0.2:8445">' +
        '<label class="label">令牌（留空=不改）</label>' +
        '<input class="token" type="password" spellcheck="false" placeholder="主机端 token.txt">' +
        '<label class="label">反代认证 Authorization（可留空）</label>' +
        '<input class="auth" spellcheck="false" placeholder="Basic xxx（nginx 前置认证时用）">' +
        '<label class="check"><input class="tls-skip" type="checkbox"> 接受自签证书</label>' +
        '<div class="row"><button class="save">保存</button><button class="test">测试</button><button class="reconnect">重连</button><button class="reset">复位</button><span class="msg"></span></div>' +
        '<label class="label">本机已授权设备</label><div class="devices"></div>' +
        '<div class="row"><input class="device-name" placeholder="设备名"><button class="add-device">生成令牌</button><span class="dev-msg"></span></div>' +
        '<label class="label">收藏的主机</label><div class="hosts"></div>' +
        '<div class="row"><button class="fav">收藏当前</button><span class="fav-msg"></span></div>' +
        '</div>'
    // 胶囊已移除：只渲染面板，由侧栏入口 / Ctrl+Shift+G 唤起。
    return panel
  }

  function stylePanel(panel) {
    var title = panel.querySelector('.title')
    if (title) {
      title.style.cssText = 'font-weight:600;margin:-4px -6px 8px;padding:4px 6px;cursor:move;' +
        'user-select:none;border-radius:6px;background:rgba(127,127,127,.12)'
    }
    var labels = panel.querySelectorAll('.label')
    for (var i = 0; i < labels.length; i += 1) labels[i].style.cssText = 'display:block;opacity:.7;margin:6px 0 2px'
    var checks = panel.querySelectorAll('.check')
    for (var c = 0; c < checks.length; c += 1) {
      checks[c].style.cssText = 'display:flex;align-items:center;gap:6px;margin:8px 0 0;opacity:.85'
    }
    var inputs = panel.querySelectorAll('input')
    for (var k = 0; k < inputs.length; k += 1) {
      if (inputs[k].className === 'scale' || inputs[k].type === 'checkbox') continue
      inputs[k].style.cssText = 'width:100%;box-sizing:border-box;padding:5px 7px;border-radius:7px;' +
        'border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:inherit'
    }
    var buttons = panel.querySelectorAll('button')
    for (var b = 0; b < buttons.length; b += 1) {
      buttons[b].style.cssText = 'border:0;border-radius:7px;padding:5px 12px;font:inherit;cursor:pointer;' +
        'background:#3b6ef6;color:#fff;flex:none'
    }
    var msgs = panel.querySelectorAll('.msg, .fav-msg, .dev-msg')
    for (var m = 0; m < msgs.length; m += 1) msgs[m].style.cssText = 'opacity:.75;word-break:break-all'
    var devices = panel.querySelector('.devices')
    if (devices) devices.style.cssText = 'margin-top:4px'
    var hosts = panel.querySelector('.hosts')
    if (hosts) hosts.style.cssText = 'margin-top:4px'
  }

  function installPanelDrag(panel, commit, markDragged) {
    var title = panel.querySelector('.title')
    var drag = null
    if (title) {
      title.addEventListener('mousedown', function (event) {
        event.preventDefault()
        var rect = panel.getBoundingClientRect()
        panel.style.left = rect.left + 'px'
        panel.style.top = rect.top + 'px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
        document.body.style.userSelect = 'none'
      })
    }
    document.addEventListener('mousemove', function (event) {
      if (!drag) return
      panel.style.left = Math.max(4, Math.min(window.innerWidth - 80, event.clientX - drag.dx)) + 'px'
      panel.style.top = Math.max(4, Math.min(window.innerHeight - 40, event.clientY - drag.dy)) + 'px'
    })
    document.addEventListener('mouseup', function () {
      if (!drag) return
      drag = null
      document.body.style.userSelect = ''
      markDragged()
      commit()
    })
  }

  function pollServer(root, state, onStatus) {
    var label = root.querySelector('.label-text')
    var refresh = function () {
      jsonFetch('/_gateway/status', { headers: { accept: 'application/json' } })
        .then(function (next) {
          if (!next) return
          state.listen = next.listen || state.listen
          if (label) label.textContent = '服务端 ' + state.listen + ' · ' + (next.clients || 0) + ' 连接'
          if (onStatus) onStatus(true)
        })
        .catch(function () { if (onStatus) onStatus(false) })
    }
    refresh()
    setInterval(refresh, 5000)
  }

  function wireServerPanel(panel, state) {
    var tokenInput = panel.querySelector('.token-read')
    var copy = panel.querySelector('.copy')
    var rotate = panel.querySelector('.rotate')
    var nameInput = panel.querySelector('.device-name')
    var addButton = panel.querySelector('.add-device')
    var secondary = [panel.querySelector('.test'), panel.querySelector('.reconnect'), panel.querySelector('.reset'), panel.querySelector('.copy')]
    for (var si = 0; si < secondary.length; si += 1) {
      if (secondary[si]) {
        secondary[si].style.background = 'rgba(127,127,127,.18)'
        secondary[si].style.color = 'inherit'
      }
    }
    var msg = panel.querySelector('.msg')
    var list = panel.querySelector('.devices')
    if (tokenInput) tokenInput.value = state.token || ''
    var render = function (devices) {
      if (!list) return
      list.innerHTML = ''
      if (!devices || devices.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有单独授权的设备）'
        empty.style.cssText = 'opacity:.6'
        list.appendChild(empty)
        return
      }
      devices.forEach(function (device) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var name = document.createElement('span')
        name.textContent = device.name
        name.style.cssText = 'flex:1'
        var revoke = document.createElement('button')
        revoke.textContent = '撤销'
        revoke.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;' +
          'background:rgba(248,81,73,.15);color:#f85149'
        revoke.addEventListener('click', function () {
          jsonFetch('/_gateway/device/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: device.id })
          }).then(function (result) { render(result.devices) }).catch(function (error) {
            if (msg) msg.textContent = String(error.message || error)
          })
        })
        row.appendChild(name)
        row.appendChild(revoke)
        list.appendChild(row)
      })
    }
    render(state.devices || [])
    if (copy) {
      copy.addEventListener('click', function () {
        var value = state.token || ''
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value)
          else if (tokenInput) { tokenInput.select(); document.execCommand('copy') }
          if (msg) msg.textContent = '已复制'
        } catch (error) { if (msg) msg.textContent = '复制失败' }
      })
    }
    if (rotate) {
      rotate.addEventListener('click', function () {
        if (!window.confirm('换新主令牌会让所有用主令牌的客户端失效，继续？')) return
        jsonFetch('/_gateway/token', { method: 'POST' }).then(function (result) {
          state.token = result.token
          if (tokenInput) tokenInput.value = result.token
          if (msg) msg.textContent = '已换新，记得同步给客户端'
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error) })
      })
    }
    if (addButton) {
      addButton.addEventListener('click', function () {
        var name = (nameInput && nameInput.value || '').trim()
        jsonFetch('/_gateway/device', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: name })
        }).then(function (result) {
          if (msg) {
            msg.style.userSelect = 'all'
            msg.textContent = result && result.token
              ? ('设备令牌（只显示这一次，请立即复制）：' + result.token)
              : '已生成设备令牌'
          }
          if (nameInput) nameInput.value = ''
          jsonFetch('/_gateway/devices').then(function (all) { render(all.devices) })
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error) })
      })
    }
  }

  function wireClientPanel(panel, state, applyScale, pillBox) {
    var modeLine = panel.querySelector('.mode-line')
    if (modeLine) {
      modeLine.style.cssText = 'opacity:.8;margin:-2px 0 6px'
      modeLine.textContent = state.target === 'gateway' ? ('当前：网关 → ' + (state.upstream || '')) : '当前：本机'
      // 上一次切换检测到两端版本不一致：把原因和逃生指令顶在这里。
      // 界面主体可能已经崩成白屏，但胶囊走 /_gateway/status（本机控制面、不经远端），
      // 又是独立的 shadow DOM，所以这段照样看得见——这是白屏时唯一的自救线索。
      var pendingWarn = read(WARN_KEY)
      if (pendingWarn && pendingWarn.local && pendingWarn.remote) {
        write(WARN_KEY, null)
        modeLine.style.cssText = 'margin:-2px 0 6px;color:#f85149;font-weight:600;line-height:1.5'
        modeLine.textContent = '两端 DSH 版本不同：本机 ' + pendingWarn.local + ' / 远端 ' + pendingWarn.remote
          + '。本机界面配远端接口会白屏，请把两端升到同一小版本线；'
          + '若已经白屏，用 DSH_GATEWAY_FORCE_LOCAL=1 重启 DSH 可先回到本机模式。'
      }
    }
    var toLocal = panel.querySelector('.to-local')
    var toGateway = panel.querySelector('.to-gateway')
    var switchTo = function (target) {
      if (modeLine) modeLine.textContent = '切换中…'
      jsonFetch('/_gateway/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: target })
      }).then(function (data) {
        // 服务端在接管后比对了两端 DSH 版本。不一致时本机前端配远端接口很可能直接白屏，
        // 所以把结论写进 localStorage 跨过 reload 带下去，由下面的 modeLine 显示原因。
        var mm = data && data.versionMismatch
        if (mm && mm.local && mm.remote) write(WARN_KEY, mm)
        location.reload()
      })
        .catch(function (error) { if (modeLine) modeLine.textContent = String(error.message || error) })
    }
    if (toLocal) {
      var activeLocal = state.target !== 'gateway'
      toLocal.style.background = activeLocal ? '#3b6ef6' : 'rgba(127,127,127,.18)'
      toLocal.style.color = activeLocal ? '#fff' : 'inherit'
      if (activeLocal) toLocal.disabled = true
      toLocal.addEventListener('click', function () { switchTo('local') })
    }
    if (toGateway) {
      var activeGateway = state.target === 'gateway'
      toGateway.style.background = activeGateway ? '#3b6ef6' : 'rgba(127,127,127,.18)'
      toGateway.style.color = activeGateway ? '#fff' : 'inherit'
      if (activeGateway) toGateway.disabled = true
      toGateway.addEventListener('click', function () { switchTo('gateway') })
    }
    var reset = panel.querySelector('.reset')
    if (reset) {
      reset.addEventListener('click', function () {
        try { localStorage.removeItem('dsh-gateway-panel') } catch (e) { /* 忽略 */ }
        var r = panel.getBoundingClientRect()
        panel.style.width = '320px'
        panel.style.height = ''
        panel.style.left = Math.max(8, window.innerWidth - 336) + 'px'
        panel.style.top = '96px'
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        if (modeLine) modeLine.textContent = '已复位'
      })
    }
    var reconnect = panel.querySelector('.reconnect')
    if (reconnect) {
      reconnect.addEventListener('click', function () {
        if (modeLine) modeLine.textContent = '重连中…'
        jsonFetch('/_gateway/reconnect', { method: 'POST' })
          .then(function () { location.reload() })
          .catch(function (error) { if (modeLine) modeLine.textContent = String(error.message || error) })
      })
    }
    var hostInfo = panel.querySelector('.host-info')
    if (hostInfo) {
      hostInfo.style.cssText = 'margin:2px 0 6px;opacity:.85;display:flex;align-items:center;gap:8px;flex-wrap:wrap'
      hostInfo.textContent = ''
      var addr = document.createElement('span')
      var share = state.addresses && state.addresses.length > 0 ? state.addresses.join(' / ') : (state.listen || '')
      if (state.listenError) {
        addr.textContent = '监听失败：' + state.listenError
        addr.style.color = '#f85149'
      } else {
        addr.textContent = share === '' ? '（未监听）' : (share + ' · ' + (state.clients || 0) + ' 连接')
      }
      var copyButton = document.createElement('button')
      copyButton.textContent = '复制令牌'
      copyButton.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;background:rgba(59,110,246,.15);color:#3b6ef6'
      copyButton.addEventListener('click', function () {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(state.hostToken || '')
          copyButton.textContent = '已复制'
        } catch (error) { copyButton.textContent = '复制失败' }
      })
      hostInfo.appendChild(addr)
      hostInfo.appendChild(copyButton)
    }
    var upstreamInput = panel.querySelector('.upstream')
    var tokenInput = panel.querySelector('.token')
    var authInput = panel.querySelector('.auth')
    var tlsSkip = panel.querySelector('.tls-skip')
    var save = panel.querySelector('.save')
    var test = panel.querySelector('.test')
    var msg = panel.querySelector('.msg')
    var hosts = panel.querySelector('.hosts')
    var fav = panel.querySelector('.fav')
    var favMsg = panel.querySelector('.fav-msg')
    var scaleInput = panel.querySelector('.scale')
    if (upstreamInput) upstreamInput.value = state.upstream || ''
    if (authInput && state.authorization) authInput.value = state.authorization
    if (tlsSkip) tlsSkip.checked = state.insecureTls === true
    if (scaleInput) {
      scaleInput.value = String((pillBox && pillBox.scale) || 1)
      scaleInput.addEventListener('input', function () {
        var value = parseFloat(scaleInput.value) || 1
        applyScale(value)
        var saved = read(PILL_KEY) || {}
        saved.scale = value
        write(PILL_KEY, saved)
      })
    }
    var deviceList = panel.querySelector('.devices')
    var deviceName = panel.querySelector('.device-name')
    var addDevice = panel.querySelector('.add-device')
    var devMsg = panel.querySelector('.dev-msg')
    var renderDevices = function (devices) {
      if (!deviceList) return
      deviceList.textContent = ''
      if (!devices || devices.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有，所有客户端共用主令牌）'
        empty.style.cssText = 'opacity:.6'
        deviceList.appendChild(empty)
        return
      }
      devices.forEach(function (device) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var name = document.createElement('span')
        name.textContent = device.name
        name.style.cssText = 'flex:1'
        var revoke = document.createElement('button')
        revoke.textContent = '撤销'
        revoke.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;background:rgba(248,81,73,.15);color:#f85149'
        revoke.addEventListener('click', function () {
          jsonFetch('/_gateway/device/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: device.id }) })
            .then(function (result) { renderDevices(result.devices) })
            .catch(function (error) { if (devMsg) devMsg.textContent = String(error.message || error) })
        })
        row.appendChild(name)
        row.appendChild(revoke)
        deviceList.appendChild(row)
      })
    }
    renderDevices(state.devices)
    if (addDevice) {
      addDevice.addEventListener('click', function () {
        jsonFetch('/_gateway/device', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: (deviceName && deviceName.value || '').trim() }) })
          .then(function (result) {
            if (devMsg) {
              devMsg.style.userSelect = 'all'
              devMsg.textContent = result && result.token
                ? ('设备令牌（只显示这一次，请立即复制）：' + result.token)
                : '已生成设备令牌'
            }
            if (deviceName) deviceName.value = ''
            jsonFetch('/_gateway/status', { headers: { accept: 'application/json' } }).then(function (next) { renderDevices(next && next.devices) })
          })
          .catch(function (error) { if (devMsg) devMsg.textContent = String(error.message || error) })
      })
    }
    var renderHosts = function () {
      if (!hosts) return
      var saved = read(HOSTS_KEY) || []
      hosts.innerHTML = ''
      if (saved.length === 0) {
        var empty = document.createElement('div')
        empty.textContent = '（还没有收藏）'
        empty.style.cssText = 'opacity:.6'
        hosts.appendChild(empty)
        return
      }
      saved.forEach(function (entry) {
        var row = document.createElement('div')
        row.style.cssText = 'display:flex;align-items:center;gap:8px;margin:4px 0'
        var link = document.createElement('a')
        link.textContent = entry.upstream
        link.href = '#'
        link.style.cssText = 'flex:1;color:#3b6ef6;text-decoration:none;overflow:hidden;text-overflow:ellipsis'
        link.addEventListener('click', function (event) {
          event.preventDefault()
          if (upstreamInput) upstreamInput.value = entry.upstream
          if (tokenInput && entry.token) tokenInput.value = entry.token
          if (authInput && entry.authorization) authInput.value = entry.authorization
          if (tlsSkip) tlsSkip.checked = entry.insecureTls === true
        })
        var remove = document.createElement('button')
        remove.textContent = '删除'
        remove.style.cssText = 'border:0;border-radius:6px;padding:3px 8px;font:inherit;cursor:pointer;' +
          'background:rgba(248,81,73,.15);color:#f85149'
        remove.addEventListener('click', function () {
          var next = (read(HOSTS_KEY) || []).filter(function (item) { return item.upstream !== entry.upstream })
          write(HOSTS_KEY, next)
          renderHosts()
        })
        row.appendChild(link)
        row.appendChild(remove)
        hosts.appendChild(row)
      })
    }
    renderHosts()
    if (fav) {
      fav.addEventListener('click', function () {
        var upstream = (upstreamInput && upstreamInput.value || '').trim()
        if (upstream === '') { if (favMsg) favMsg.textContent = '先填上游地址'; return }
        var entry = {
          upstream: upstream,
          token: (tokenInput && tokenInput.value || '').trim(),
          authorization: (authInput && authInput.value || '').trim(),
          insecureTls: !!(tlsSkip && tlsSkip.checked)
        }
        var saved = (read(HOSTS_KEY) || []).filter(function (item) { return item.upstream !== upstream })
        saved.push(entry)
        write(HOSTS_KEY, saved)
        renderHosts()
        if (favMsg) favMsg.textContent = '已收藏'
      })
    }
    if (test) {
      test.addEventListener('click', function () {
        if (msg) msg.textContent = '测试中…'
        jsonFetch('/_gateway/probe-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            upstream: (upstreamInput && upstreamInput.value || '').trim(),
            token: (tokenInput && tokenInput.value || '').trim(),
            authorization: (authInput && authInput.value || '').trim(),
            insecureTls: !!(tlsSkip && tlsSkip.checked)
          })
        }).then(function (result) {
          if (msg) msg.textContent = result && result.ok ? ('通，' + result.ms + ' ms') : ('不通：' + ((result && result.error) || '远端无响应'))
        }).catch(function (error) { if (msg) msg.textContent = String(error.message || error).slice(0, 80) })
      })
    }
    if (save) {
      save.addEventListener('click', function () {
        var payload = { upstream: (upstreamInput && upstreamInput.value || '').trim() }
        var typed = (tokenInput && tokenInput.value || '').trim()
        if (typed !== '') payload.token = typed
        var authorization = (authInput && authInput.value || '').trim()
        if (authorization !== '') payload.authorization = authorization
        else payload.authorization = ''
        payload.insecureTls = !!(tlsSkip && tlsSkip.checked)
        if (msg) msg.textContent = '保存中…'
        jsonFetch('/_gateway/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function () { location.reload() })
          .catch(function (error) { if (msg) msg.textContent = String(error.message || error).slice(0, 100) })
      })
    }
  }

  function run() {
    fetch('/_gateway/status', { headers: { accept: 'application/json' } })
      .then(function (response) { return response.ok ? response.json() : null })
      .then(function (state) {
        if (state && (state.switchable || state.mode === 'server') && document.body) mount(state)
      })
      .catch(function () {})
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run)
  else run()
})()`
