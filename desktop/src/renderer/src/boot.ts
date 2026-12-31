// This entry must remain independent of React and the workbench module graph.
// A failed import must leave a usable recovery action in the original document.
const startup = document.getElementById("startup")!;
const retry = startup.querySelector("button")!;
const message = startup.querySelector("span")!;

function offerRetry(text: string, failed = false) {
  if (!startup.isConnected) return;
  startup.dataset.feedback = failed ? "error" : "warning";
  message.setAttribute("role", failed ? "alert" : "status");
  message.textContent = text;
  retry.hidden = false;
}

retry.addEventListener("click", () => window.location.reload());
const timer = window.setTimeout(() => offerRetry("工作台加载时间较长，请稍候或重新加载。"), 10_000);
void import("./main")
  .then(({ start }) => start())
  .catch(() => offerRetry("工作台加载失败，请重新加载。", true))
  .finally(() => window.clearTimeout(timer));
