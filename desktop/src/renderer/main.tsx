import React from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

const params = new URLSearchParams(location.search);
const error = params.get("error");
const warning = params.get("warning");
function Startup() {
  return <section aria-live="polite">
    <h1>{error ? "无法打开 AgentDrive" : warning ? "挂载分支前需要准备的依赖" : "正在打开 AgentDrive"}</h1>
    <p>{error || warning || (params.has("preparing") ? "正在解压内置的 CSGClaw 沙盒模板。首次打开需要一些时间。" : "正在连接本机工作区。")}</p>
    {warning && <a href="#continue">进入工作区</a>}
    {error && <><p>服务日志保存在 <code>{params.get("log")}</code></p><a href="#retry">重新连接</a></>}
  </section>;
}
createRoot(document.getElementById("root")!).render(<Startup />);
