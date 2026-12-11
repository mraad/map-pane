// Wait for complete startup lines, retaining diagnostics. Socket callers wait beyond the TCP URL.
export function serverReady(child, { socket = false, allowDown = false, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = "", stderr = "", url, page, settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      if (error) {
        child.kill();
        reject(new Error(`${error.message}${stderr ? `: ${stderr.trim()}` : ""}`));
      } else resolve(result);
    };
    const onData = (chunk) => {
      buffer += chunk;
      let end;
      while (!settled && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line.startsWith("BRIDGE down ")) {
          const down = line.slice("BRIDGE down ".length);
          return allowDown ? finish(null, { down }) : finish(new Error(`Server startup failed: ${down}`));
        }
        if (!url) {
          url = line.replace(/^bridge: /, "");
          if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) return finish(new Error("Server printed an invalid URL"));
        } else if (!page) {
          // The page URL: the bridge URL with its key (?k=).
          page = line.replace(/^page: /, "");
          if (!page.startsWith(`${url}?k=`)) return finish(new Error("Server printed an invalid page URL"));
          if (!socket) return finish(null, { url, page, key: new URL(page).searchParams.get("k") });
        } else if (line.startsWith("SOCKET ")) {
          return finish(null, { url, page, key: new URL(page).searchParams.get("k"), socket: line.slice("SOCKET ".length) });
        }
      }
    };
    const onStderr = (chunk) => {
      stderr += chunk;
      if (socket && /^command socket:/m.test(stderr)) finish(new Error("Server command socket failed"));
    };
    const onError = (error) => finish(error);
    const phase = socket ? "command socket" : "URL";
    // close follows stderr draining, so early-exit errors include the diagnostic.
    const onClose = (code, signal) => finish(new Error(`Server exited before its ${phase} (${signal ?? code})`));
    const timer = setTimeout(() => finish(new Error(`Server ${phase} timed out`)), timeout);
    child.stdout.on("data", onData);
    child.stderr.on("data", onStderr);
    child.on("error", onError);
    child.on("close", onClose);
  });
}

// The page URL (with its key): what a browser opens.
export const serverUrl = (child, timeout = 5000) => serverReady(child, { timeout }).then(({ page }) => page);
