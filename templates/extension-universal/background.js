// Universal Saba bridge: optional proxy for Google domains + toolbar button opens the stored-apps page.
// Google domains routed through the proxy so login and Gemini share one IP
const GOOGLE_DOMAINS = [
  "google.com", "google", "gstatic.com", "googleapis.com",
  "googleusercontent.com", "gemini.google", "withgoogle.com", "ggpht.com"
];

function buildPac(type, host, port) {
  const target = type === "HTTP" ? `PROXY ${host}:${port}` : `SOCKS5 ${host}:${port}; SOCKS ${host}:${port}`;
  const list = JSON.stringify(GOOGLE_DOMAINS);
  return `function FindProxyForURL(url, host) {
    var d = ${list};
    for (var i = 0; i < d.length; i++) {
      if (host === d[i] || dnsDomainIs(host, "." + d[i])) return "${target}";
    }
    return "DIRECT";
  }`;
}

async function applyProxy() {
  const { enabled, type = "SOCKS5", host, port } = await chrome.storage.local.get(["enabled", "type", "host", "port"]);
  if (enabled && host && port) {
    await chrome.proxy.settings.set({
      value: { mode: "pac_script", pacScript: { data: buildPac(type, host, port) } },
      scope: "regular"
    });
  } else {
    await chrome.proxy.settings.clear({ scope: "regular" });
  }
}

chrome.runtime.onInstalled.addListener(applyProxy);
chrome.runtime.onStartup.addListener(applyProxy);
chrome.storage.onChanged.addListener((c) => {
  if (c.enabled || c.type || c.host || c.port) applyProxy();
});

// The toolbar button opens the options page (stored apps, export/delete, proxy).
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
