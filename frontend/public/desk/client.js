// 移动工作台的极简 DOM 辅助。业务编排见 main.js，数据规则见 desk-model.js。
export const $ = (id) => document.getElementById(id);

export function notify(message, error = false) {
  const node = $("status");
  if (!node) return;
  node.textContent = message || "";
  node.classList.toggle("error", Boolean(error));
  node.dataset.tone = error ? "error" : "ok";
}

export function clearNotify() {
  const node = $("status");
  if (!node) return;
  node.textContent = "";
  node.classList.remove("error");
  delete node.dataset.tone;
}

export async function api(path, data) {
  const response = await fetch(
    path,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : `请求失败（${response.status}）`,
    );
  }
  return response.json();
}

/**
 * 事件绑定辅助：默认阻止表单提交。
 * 注意：busy 锁只保护「这一个元素」上的一次异步动作；
 * 定位按钮的并发隔离在 main.js 里按草稿/请求令牌处理，不能用这里的元素锁
 * 把上一笔草稿在途的定位变成下一笔草稿点击不动。
 */
export function action(element, event, fn) {
  let busy = false;
  element.addEventListener(event, async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    element.setAttribute("aria-busy", "true");
    try {
      await fn(e);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      busy = false;
      element.removeAttribute("aria-busy");
    }
  });
}

export function list(items, render, empty) {
  const host = $("items");
  if (!host) return;
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    article.className = "log-item";
    article.dataset.testid = "log-item";
    render(article, item);
    return article;
  });
  if (nodes.length) {
    host.replaceChildren(...nodes);
  } else {
    const emptyNode = document.createElement("p");
    emptyNode.className = "log-empty";
    emptyNode.textContent = typeof empty === "string" ? empty : "本机尚无观察记录。";
    host.replaceChildren(emptyNode);
  }
}
