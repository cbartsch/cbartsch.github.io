// Helpers for the HTML pages of WASM apps (see cb_configure_wasm_app() in cmake/CbUtilsWasm.cmake, which copies this
// file next to the page), all in the global object WasmUtils:
//   WasmUtils.initGoogleAnalytics(measurementId)  Google Analytics with logScreen(name) and
//                                                 logEvent(name, parameters) for the app
//   WasmUtils.applyWebGLWorkarounds()             WebGL fixes and debugging, see the URL parameters below
//   WasmUtils.disableBrowserTouchHandling()       all touch input to the app (no long press menu, gestures)
//   WasmUtils.startApp(options)                   loads and starts the Qt app with a loading progress, shows a
//                                                 reload button if it fails (also errors while starting), exits or
//                                                 loses its WebGL context, resumes its audio on user input
//   WasmUtils.appReady()                          hides the loading screen (with startApp() option waitForAppReady,
//                                                 called by the app, see WebUtils.appReady())
//
// URL parameters of the page:
//   ?webgldebug  log details of failing WebGL draw calls (active shaders, vertex attributes)
//   ?nowebglfix  disable the workaround for vertex attributes without buffer (to test the bug)
window.WasmUtils = (() => {
  // hides the loading screen once the app is ready (set by startApp(), see appReady())
  let onAppReady = () => {}

  function appReady() {
    onAppReady()
  }

  // Google Analytics (GA4) of the page: loads gtag.js and defines the global gtag(), logScreen(name) and
  // logEvent(name, parameters), which the app calls via EM_JS (see Analytics.qml / web_utils_wasm.cpp),
  // without the automatic page view on load (the app logs its screens itself)
  function initGoogleAnalytics(measurementId) {
    const script = document.createElement("script")
    script.async = true
    script.src = "https://www.googletagmanager.com/gtag/js?id=" + measurementId
    document.head.appendChild(script)

    console.log("Load and init GTAG.")
    window.dataLayer ??= []
    window.gtag = function() {
      window.dataLayer.push(arguments)
    }
    window.gtag("js", new Date())
    window.gtag("config", measurementId, { send_page_view: false })

    // a screen of the single page app as page view
    window.logScreen = (name) => {
      const location = window.location.origin + window.location.pathname + "#" + name
      console.log("Send page_view:", name, "location:", location)
      window.gtag("event", "page_view", {
        page_title: name,          // shown as screen name in GA4
        page_location: location,   // distinct "page" per screen
      })
    }

    // an event of the app with its parameters (an object of names and values, e.g. { points: 42 })
    window.logEvent = (name, parameters) => {
      console.log("Send event:", name, JSON.stringify(parameters))
      window.gtag("event", name, parameters)
    }
  }

  // calls callback(prototype) for each WebGL context type the browser supports
  function forEachWebGLPrototype(callback) {
    for(const context of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
      if(context) {
        callback(context.prototype)
      }
    }
  }

  // WebGL workaround: Qt sometimes leaves a vertex attribute enabled whose buffer has been deleted (e.g. after
  // resizing). WebGL then rejects every draw call with INVALID_OPERATION ("no buffer is bound to enabled attribute")
  // and the whole content disappears. Before each draw, enabled attributes without a buffer are disabled again: safe,
  // because no draw call can use such an attribute anyway.
  function fixUnboundVertexAttribs() {
    forEachWebGLPrototype((proto) => {
      const enable = proto.enableVertexAttribArray
      const disable = proto.disableVertexAttribArray

      // locations that were ever enabled, so only those are checked per draw call (never removed: an attribute
      // disabled in one vertex array object may still be enabled in another one)
      const usedLocations = new Set()
      const reportedLocations = new Set()

      proto.enableVertexAttribArray = function(index) {
        usedLocations.add(index)
        return enable.call(this, index)
      }

      const disableUnboundAttribs = (gl) => {
        for(const index of usedLocations) {
          if(gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_ENABLED)
             && !gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING)) {
            disable.call(gl, index)

            if(!reportedLocations.has(index)) {
              reportedLocations.add(index)
              console.warn("WebGL workaround: disabled vertex attribute", index, "without buffer")
            }
          }
        }
      }

      const drawFunctions = ["drawArrays", "drawElements", "drawArraysInstanced",
                             "drawElementsInstanced", "drawRangeElements"]

      for(const name of drawFunctions) {
        const draw = proto[name]
        if(!draw) {
          continue
        }

        proto[name] = function(...args) {
          disableUnboundAttribs(this)
          return draw.apply(this, args)
        }
      }
    })
  }

  // WebGL debugging: logs failing draw calls with the active shaders and vertex attributes that are enabled without
  // a buffer
  function logFailingDrawCalls() {
    forEachWebGLPrototype((proto) => {
      const drawElements = proto.drawElements

      proto.drawElements = function(...args) {
        drawElements.apply(this, args)

        const error = this.getError()
        if(error === this.NO_ERROR) {
          return
        }

        const attribs = []
        for(let i = 0; i < this.getParameter(this.MAX_VERTEX_ATTRIBS); i++) {
          if(this.getVertexAttrib(i, this.VERTEX_ATTRIB_ARRAY_ENABLED)) {
            const buffer = this.getVertexAttrib(i, this.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING)
            attribs.push(i + (buffer ? ": buffer" : ": NO BUFFER"))
          }
        }
        console.warn("drawElements error", error, "attribs:", attribs.join(", "))

        const program = this.getParameter(this.CURRENT_PROGRAM)
        for(const shader of program ? this.getAttachedShaders(program) : []) {
          console.warn(this.getShaderSource(shader))
        }
      }
    })
    console.log("WebGL debugging enabled")
  }

  // the WebGL workaround (unless ?nowebglfix) and debugging (with ?webgldebug), before the app creates its context
  function applyWebGLWorkarounds() {
    const urlParams = new URLSearchParams(window.location.search)
    if(!urlParams.has("nowebglfix")) {
      fixUnboundVertexAttribs()
    }
    if(urlParams.has("webgldebug")) {
      logFailingDrawCalls()
    }
  }

  // pointers held down on the page (e.g. fingers steering a game) are released when the page is hidden (another tab
  // or app, the screen locked): the browser sends no pointerup or pointercancel for them then, so the app would keep
  // them pressed after the page comes back (e.g. keep steering, also after a new tap), they get a pointerup instead.
  // A pointercancel of the browser (e.g. when it takes over a touch itself) also becomes a pointerup: Qt (6.8) only
  // forgets a touch point on pointerup, after a pointercancel it sends the old point along with the next touch as
  // still held (see ClientArea::deliverEvent() in qwasmwindowclientarea.cpp), e.g. steering to its side for good.
  function releasePointersWhenHidden() {
    // pointers that are down by pointerId: the original target (Qt's canvas is in a shadow DOM, the document only sees
    // its host as target) and the event with the position for the release
    const downPointers = new Map()

    // Qt releases the pointer capture on pointerup, which throws for a pointer the browser no longer has (e.g. after
    // the page was hidden) and would abort Qt's handling of the event
    const releasePointerCapture = Element.prototype.releasePointerCapture
    Element.prototype.releasePointerCapture = function(pointerId) {
      if(this.hasPointerCapture(pointerId)) {
        releasePointerCapture.call(this, pointerId)
      }
    }

    // a pointerup of the pointer to its original target, at the position of the event
    const releasePointer = (target, event) => {
      target.dispatchEvent(new PointerEvent("pointerup", {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        isPrimary: event.isPrimary,
        clientX: event.clientX,
        clientY: event.clientY,
        bubbles: true,
        composed: true
      }))
    }

    document.addEventListener("pointerdown", (event) => {
      downPointers.set(event.pointerId, { target: event.composedPath()[0], event })
    }, true)
    document.addEventListener("pointerup", (event) => downPointers.delete(event.pointerId), true)

    // the browser's pointercancel does not reach the app (captured at the document, before Qt's canvas), a pointerup
    // replaces it (only the browser's own: the replacement is not trusted)
    document.addEventListener("pointercancel", (event) => {
      if(!event.isTrusted) {
        return
      }

      event.stopImmediatePropagation()
      downPointers.delete(event.pointerId)
      releasePointer(event.composedPath()[0], event)
    }, true)

    const releaseDownPointers = () => {
      for(const { target, event } of downPointers.values()) {
        console.log("Release pointer", event.pointerId, "held down while the page was hidden")
        releasePointer(target, event)
      }
      downPointers.clear()
    }

    document.addEventListener("visibilitychange", () => {
      if(document.hidden) {
        releaseDownPointers()
      }
    })
    window.addEventListener("pagehide", releaseDownPointers)
    window.addEventListener("blur", releaseDownPointers)
  }

  // audio contexts of the page (e.g. the one of Qt's audio output, created by Emscripten's OpenAL) are resumed on
  // every user input that allows playing audio: browsers create them suspended without such an input. Emscripten
  // itself resumes them only once, on keydown, mousedown or touchstart. Chrome on Android does not allow audio on a
  // touchstart, and pages that disable the touch handling of the browser get no mousedown from taps (see
  // disableBrowserTouchHandling()), so there would be no sound at all. Also resumed after the browser suspended them
  // (e.g. while the page was in the background).
  function resumeAudioOnUserInput() {
    const contexts = []
    for(const name of ["AudioContext", "webkitAudioContext"]) {
      const AudioContextType = window[name]
      if(!AudioContextType) {
        continue
      }

      window[name] = class extends AudioContextType {
        constructor(...args) {
          super(...args)
          contexts.push(this)
        }
      }
    }

    const resumeContexts = () => {
      for(const context of contexts) {
        if(context.state !== "running" && context.state !== "closed") {
          context.resume().then(() => console.log("Audio resumed"), () => {})
        }
      }
    }

    // the events that allow audio (pointerup and touchend for touches, not pointerdown or touchstart), also a bit
    // later: the app may create its context while handling the same input
    for(const type of ["pointerup", "touchend", "click", "keydown"]) {
      document.addEventListener(type, () => {
        resumeContexts()
        setTimeout(resumeContexts, 0)
      }, true)
    }
  }

  // touch input only goes to the app, e.g. for a game steered by holding a finger down, which would be a long press
  // for the browser (use with the CSS touch-action: none and user-select: none on all elements)
  function disableBrowserTouchHandling() {
    // no browser context menu on a long press (or right click)
    window.addEventListener("contextmenu", (event) => event.preventDefault())

    // no browser handling of touches at all (long press, gestures, simulated mouse events): Qt gets the touch input
    // as pointer events, which still arrive (passive: false, otherwise preventDefault() is ignored)
    document.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false })
  }

  // downloads the .wasm file and compiles it while it streams in (like Qt's own loading), calls
  // onProgress(loadedBytes) for every received chunk and onDownloaded() at the end, returns the compiled module
  // (the received bytes are counted after decompression: the Content-Length of a server that compresses the file
  // would be smaller than the size of the file)
  async function compileWasm(url, onProgress, onDownloaded) {
    const startTime = performance.now()
    const response = await fetch(url)
    if(!response.ok) {
      throw new Error(`Could not load ${url}: ${response.status}`)
    }

    let loadedBytes = 0
    const counter = new TransformStream({
      transform(chunk, controller) {
        loadedBytes += chunk.byteLength
        onProgress(loadedBytes)
        controller.enqueue(chunk)
      },
      flush() {
        console.log(`WASM downloaded after ${Math.round(performance.now() - startTime)} ms (${loadedBytes} bytes)`)
        onDownloaded()
      }
    })

    // compileStreaming() needs the content type of WebAssembly, whatever the server sends
    const headers = { "Content-Type": "application/wasm" }
    const module = await WebAssembly.compileStreaming(new Response(response.body.pipeThrough(counter), { headers }))
    console.log(`WASM compiled after ${Math.round(performance.now() - startTime)} ms`)

    // the app starts right after: instantiating it and starting Qt block the page for a while (on phones for seconds,
    // in the single-threaded build without a break), so the browser shows the text of onDownloaded() first
    await waitForPaint()
    return module
  }

  // resolves after the browser painted the page (e.g. a new loading text), before a long task blocks it
  // (at the latest after 100 ms: a hidden page gets no animation frames)
  function waitForPaint() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0))
      setTimeout(resolve, 100)
    })
  }

  // loads and starts the Qt app with qtLoad() (qtloader.js and qwebchannel.js must be loaded), options:
  // - entryFunction: Emscripten module factory created by Qt (EXPORT_NAME, the global of <app>.js)
  // - wasmUrl, wasmSize: the .wasm file and its size in bytes (0 = unknown, the progress shows megabytes then)
  // - loader, status, reloadButton, screen: the elements of the page: shown while loading or after the app failed,
  //   its text, a button to reload the page (hidden while loading), and the container of the app (default: #loader,
  //   #status, #reload, #screen)
  // - waitForAppReady: keeps the loading screen over the app after Qt loaded until the app calls appReady(), e.g.
  //   after its first frames: compiling their shaders blocks the page, the loading screen animates in the browser
  //   (CSS animations of transform, e.g. the .spinner of common.css), the app's own indicator would freeze
  // shows "Loading... n %" while downloading, "Starting..." while compiling the rest, starting Qt and loading the QML,
  // then the app (or the reason with the reload button if it fails, exits or loses its WebGL context), releases
  // pointers held down while the page is hidden (see releasePointersWhenHidden()) and resumes the audio on user input
  // (see resumeAudioOnUserInput())
  async function startApp(options) {
    const loader = options.loader ?? document.querySelector("#loader")
    const status = options.status ?? document.querySelector("#status")
    const reloadButton = options.reloadButton ?? document.querySelector("#reload")
    const screen = options.screen ?? document.querySelector("#screen")
    const wasmSize = options.wasmSize ?? 0
    const waitForAppReady = options.waitForAppReady ?? false

    // all frames in the stack of errors (Safari and Chrome keep only the innermost frames by default), for the summary
    // of a failed start (see summarizeStack())
    Error.stackTraceLimit = Infinity

    // isFailed: the app cannot continue, only a reload helps
    const showLoader = (text, isFailed = false) => {
      status.textContent = text
      status.style.whiteSpace = "pre-line" // the line breaks of a stack summary
      if(reloadButton) {
        reloadButton.hidden = !isFailed
      }
      loader.classList.toggle("failed", isFailed) // hides the spinner (see common.css)
      loader.style.display = "flex"
      screen.style.display = "none"
    }

    // pointerup instead of click: pages that disable the touch handling of the browser get no clicks from taps
    reloadButton?.addEventListener("pointerup", () => window.location.reload())

    // mobile browsers can drop the WebGL context of a page in the background (e.g. to free GPU memory), the app
    // cannot recreate it: listened to on every canvas that gets a WebGL context (the event does not leave the shadow
    // DOM of Qt's canvas), only for canvases on the page (not e.g. one created to read the GPU name and dropped)
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function(type, ...args) {
      if(String(type).startsWith("webgl") && !this.hasContextLostListener) {
        this.hasContextLostListener = true
        this.addEventListener("webglcontextlost", () => {
          if(!this.isConnected) {
            return
          }

          console.error("WebGL context lost")
          showLoader("The graphics were reset by the browser.", true)
        })
      }
      return getContext.call(this, type, ...args)
    }

    releasePointersWhenHidden()
    resumeAudioOnUserInput()

    // errors while starting that do not reach the catch below, e.g. in a thread's worker or a promise of Emscripten:
    // shown with the reload button instead of staying at "Starting..." (on phones the only way to see them without a
    // remote debugger), ignored once the app is shown (it may continue after an error)
    let isLoaded = false
    const showStartError = (error) => {
      if(isLoaded) {
        return
      }

      console.error(error)
      showLoader("Failed to start: " + (error?.message ?? error) + summarizeStack(error), true)
    }
    window.addEventListener("error", (event) => showStartError(event.error ?? event.message))
    window.addEventListener("unhandledrejection", (event) => showStartError(event.reason))

    const showScreen = () => {
      isLoaded = true
      loader.style.display = "none"
      screen.style.display = "block"
    }

    // the app draws below the loading screen (it covers the app, see #loader in common.css) until it is ready
    const showScreenBelowLoader = () => {
      screen.style.display = "block"
      onAppReady = showScreen
    }

    // progress of the download in percent (at most 99 until the download ended), or the loaded megabytes if the size
    // is not known
    const showProgress = (loadedBytes) => {
      if(wasmSize > 0) {
        const percent = Math.min(99, Math.floor(100 * loadedBytes / wasmSize))
        status.textContent = `Loading... ${percent} %`
      }
      else {
        status.textContent = `Loading... ${(loadedBytes / 1e6).toFixed(0)} MB`
      }
    }

    try {
      showLoader("Loading...")

      // Emscripten uses this object as the module: properties set here or by C++ (EM_ASM/val) are shared
      const config = {
        // Felgo calls felgoInitialized.felgoInitWebTransport() after the main QML file is loaded and then sets up its
        // QWebChannel to the page (crashes in FelgoApplication::initializeWebChannel() without it). Same as Felgo's
        // wasm_shell_felgo.html, which is written for the loader API before Qt 6.6.
        felgoInitialized: {
          felgoInitWebTransport: () => {
            const transport = { send: config.felgoWebTransportSender }

            // messages from C++ to the page
            config.felgoWebTransportReceiver = {
              call: (message) => {
                try {
                  transport.onmessage({ data: message })
                }
                catch(e) {
                  console.error(e)
                }
              }
            }

            // the channel object webObject only syncs the page URL and title, not used by the apps
            new QWebChannel(transport, () => {})
          }
        },

        qt: {
          entryFunction: options.entryFunction,

          // downloaded and compiled here with progress, instead of by the loader: after the download, compiling the
          // rest, starting Qt and loading the QML take a while ("Starting...", until onLoaded)
          module: compileWasm(options.wasmUrl, showProgress, () => showLoader("Starting...")),

          containerElements: [screen],
          onLoaded: waitForAppReady ? showScreenBelowLoader : showScreen,
          onExit: (exitData) => {
            let text = "Application exited"
            if(exitData.code !== undefined) {
              text += ` with code ${exitData.code}`
            }
            if(exitData.text !== undefined) {
              text += ` (${exitData.text})`
            }
            showLoader(text, true)
          }
        }
      }

      await qtLoad(config)
    }
    catch(e) {
      console.error(e)
      showLoader("Failed to start: " + e + summarizeStack(e), true)
    }
  }

  // the functions in the stack of an error that occur most often, with their counts and the number of frames, e.g. to
  // find the recursion of a stack overflow on a phone without a remote debugger ("" without a stack, readable names
  // in release builds need the CMake option WASM_FUNCTION_NAMES)
  function summarizeStack(error, maxFunctions = 8, maxNameLength = 70) {
    // only the frames (Chrome starts with the message)
    const lines = String(error?.stack ?? "").split("\n").map((line) => line.trim())
      .filter((line) => line.startsWith("at ") || line.includes("@"))
    if(lines.length === 0) {
      return ""
    }

    // the function of a frame: "name@location" (Safari, Firefox) or "at name (location)" (Chrome), with WASM
    // functions as "wasm-function[name or index]"
    const functionName = (line) => {
      const name = line.startsWith("at ") ? line.slice(3).split(" (")[0] : line.slice(0, line.lastIndexOf("@"))
      const wasmName = name.match(/wasm-function\[(.*)\]/)?.[1]
      return wasmName ?? (name || "?")
    }

    const counts = new Map()
    for(const line of lines) {
      const name = functionName(line)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }

    const shorten = (name) => name.length > maxNameLength ? name.slice(0, maxNameLength - 3) + "..." : name
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, maxFunctions)
    const topLines = top.map(([name, count]) => `${count}x ${shorten(name)}`)
    return `\n\n${lines.length} frames, most frequent:\n` + topLines.join("\n")
  }

  return { initGoogleAnalytics, applyWebGLWorkarounds, disableBrowserTouchHandling, compileWasm, startApp, appReady }
})()
