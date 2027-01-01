/**
 * Lets pages start web workers from their own files, added to every page after the reporter.
 *
 * A page's frame has an opaque origin, and a browser only starts a worker from a script of the page's own origin, so
 * `new Worker('/assets/worker.js')` is refused there. So the worker starts from a blob of the page's own that loads the
 * real script. A module is imported by a classic worker: Chromium won't start a module worker from an opaque origin's
 * blob, and one from a data: URL can't read the page's blobs. The worker still has an opaque origin and inherits the
 * page's CSP: it reaches no more than the page does. Pages drawn outside a frame (show_page's check, thumbnails) go the
 * same way, so a check sees what the user will.
 *
 * `install` runs in the page and, from its own source, in each worker, where it also stands in for the script's address:
 * the worker's own is the blob's, which relative URLs can't resolve against.
 */
export const WORKER_BRIDGE = `(() => {
  // Named, so its source can still refer to itself in a worker.
  const install = function install(scope, workerBase) {
    const NativeWorker = scope.Worker;
    const NativeURL = scope.URL;
    const quote = JSON.stringify;
    const base = () => workerBase ?? document.baseURI;
    // Over HTTP a preview is mounted below the origin's root, maybe under a ticket, and a mod's page
    // a folder further down; in the app it has its own host.
    const mount = /^(https?:\\/\\/[^/]+)(\\/_preview\\/(?:~[^/]+\\/)?(?:pending\\.attachments\\/[0-9a-f-]{36}(?=\\/)|[^/]+))\\//.exec(base());
    // As the page means it: "/assets/x.js" is in the preview, as it is in the page's own src and href.
    const resolve = (url) => {
      const { href } = new NativeURL(url, base());
      if (!mount || !href.startsWith(mount[1] + "/") || href.startsWith(mount[1] + "/_preview/")) return href;
      return mount[1] + mount[2] + href.slice(mount[1].length);
    };
    // For messages, which are shown and sent on: the path in the preview, without the ticket that opens it.
    const label = (text) => text.replace(/https?:\\/\\/[^/\\s]+\\/_preview\\/(?:~[^/\\s]+\\/)?[^/\\s]+|werk-preview:\\/\\/[^/\\s]+/g, "");

    if (workerBase) {
      const address = (input) => (typeof input === "string" || input instanceof NativeURL ? resolve(input) : input);
      Object.defineProperty(scope, "location", { value: new NativeURL(workerBase), configurable: true });
      const nativeFetch = scope.fetch;
      scope.fetch = (input, init) => nativeFetch.call(scope, address(input), init);
      scope.Request = class Request extends scope.Request {
        constructor(input, init) {
          super(address(input), init);
        }
      };
      const open = scope.XMLHttpRequest.prototype.open;
      scope.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        return open.call(this, method, address(url), ...rest);
      };
      const nativeImport = scope.importScripts;
      scope.importScripts = (...urls) => nativeImport.apply(scope, urls.map(resolve));
    }

    if (!NativeWorker) return;
    // One blob for each script, however often it's started: revoking them could race with the browser fetching one.
    const loaders = new Map();
    const start = (url, module) => {
      const key = module + " " + url;
      if (loaders.has(key)) return loaders.get(key);
      const setup = "(" + install + ")(self, " + quote(url) + ");";
      const load = module ? importModule : importClassic;
      const source = setup + "\\n(" + load + ")(" + quote(url) + ", " + quote("The web worker " + label(url) + " didn't start: ") + ", " + label + ");";
      const loader = NativeURL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      loaders.set(key, loader);
      return loader;
    };
    const importClassic = (url, failed, label) => {
      try {
        importScripts(url);
      } catch (err) {
        throw new Error(failed + label(String(err?.message ?? err)));
      }
    };
    // A module worker gets its messages once its script runs, but import() doesn't hold them: keep them until the script
    // listens (it may wait for one before it finishes) or is done.
    const importModule = (url, failed, label) => {
      const held = [];
      let replayed;
      const hold = (e) => {
        if (e === replayed) return;
        e.stopImmediatePropagation();
        held.push(e);
      };
      const listen = self.addEventListener;
      listen.call(self, "message", hold);
      // Each in a task of its own, as the browser would, so the script can listen anew between two. Those that arrive
      // meanwhile wait their turn. A channel's tasks aren't slowed down like repeated timeouts.
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        const next = held.shift();
        if (!next) {
          self.removeEventListener("message", hold);
          port1.close();
          return;
        }
        port2.postMessage(0);
        replayed = new MessageEvent("message", { data: next.data, ports: [...next.ports] });
        self.dispatchEvent(replayed);
      };
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        port2.postMessage(0);
      };
      self.addEventListener = (type, ...rest) => {
        listen.call(self, type, ...rest);
        if (type === "message") release();
      };
      let owner = self;
      while (owner && !Object.getOwnPropertyDescriptor(owner, "onmessage")) owner = Object.getPrototypeOf(owner);
      const native = owner && Object.getOwnPropertyDescriptor(owner, "onmessage");
      if (native?.set)
        Object.defineProperty(self, "onmessage", {
          configurable: true,
          enumerable: true,
          get: () => native.get.call(self),
          set: (handler) => {
            native.set.call(self, handler);
            release();
          },
        });
      import(url).then(release, (err) =>
        setTimeout(() => { throw new Error(failed + label(String(err?.message ?? err))); }),
      );
    };
    scope.Worker = class Worker extends NativeWorker {
      constructor(script, options) {
        let url;
        try {
          url = resolve(script);
        } catch {
          // Not an address: let the browser say so.
        }
        const own = !url || /^(blob|data):/.test(url);
        super(own ? script : start(url, options?.type === "module"), own ? options : { ...options, type: "classic" });
        // An error thrown in a worker reaches the page's own handler; one that didn't load only fires here, unexplained.
        if (!workerBase)
          this.addEventListener("error", (e) => {
            if (e.message) return;
            setTimeout(() => {
              if (!e.defaultPrevented) scope.__loopReport?.("The web worker " + (own ? "" : label(url) + " ") + "didn't load.");
            });
          });
      }
    };
  };
  install(window);
})();`;
