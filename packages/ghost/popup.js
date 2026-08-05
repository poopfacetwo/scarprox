// Flopy Ghost popup: quick URL translation + live proxied-request count.
const input = document.getElementById("input");
const out = document.getElementById("out");
const count = document.getElementById("count");

const translate = () => {
  const url = input.value.trim();
  if (!url) {
    out.textContent = "";
    return;
  }
  chrome.runtime.sendMessage({ type: "GHOST_TRANSLATE", url }).then((res) => {
    out.textContent = res?.cleanUrl || url;
  });
};

const refreshCount = () => {
  chrome.runtime.sendMessage({ type: "GHOST_GET_REQUESTS" }).then((res) => {
    const total = (res?.requests || []).length;
    count.textContent = total
      ? total + " proxied requests captured"
      : "no proxied requests yet";
  });
};

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") translate();
});
input.addEventListener("input", translate);
refreshCount();
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "GHOST_NEW_REQUESTS") refreshCount();
  return false;
});