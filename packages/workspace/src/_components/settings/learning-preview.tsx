import type { CodeGuide } from "@best/contracts";
import { GuideDocument } from "../code-guide/document";
import css from "./learning-preview.module.css";

export const sampleGuide: CodeGuide = {
  id: "36eab1b9-e64c-4aa6-b703-2ac2ac29b88a",
  title: "避免重复保存",
  summary: "连续点两次保存，只发一次请求。等这次请求结束，无论成功还是失败，都能再次保存。",
  progress: { known: [0], revisit: [1] },
  steps: [
    {
      title: "拦住第二次点击",
      summary: "请求发出前先标记为忙碌，后续点击一进来就返回。",
      files: [{
        path: "src/form.ts", startLine: 1,
        code: [
          "import { submit } from './api';",
          "let pending = false;",
          "",
          "export async function save(title: string) {",
          "  if (pending) return;",
          "  pending = true;",
          "  try {",
          "    await submit(title);",
          "  } finally {",
          "    pending = false;",
          "  }",
          "}",
        ].join("\n"),
        before: { source: "turn", startLine: 1, code: [
          "import { submit } from './api';", "",
          "export async function save(title: string) {", "  await submit(title);", "}",
        ].join("\n") },
        notes: [
          { line: 5, endLine: 6, title: "先检查，再标记", body: "第一次点击把开关打开。第二次点击看到开关已经打开，就在这里停下。", detail: "这个开关只管当前页面。其他设备发来的重复请求还需要服务端识别。" },
          { line: 8, title: "等保存结束", body: "这里要等接口返回。少了 await，下一行就会过早地解除限制。" },
          { line: 9, endLine: 10, title: "失败也能重试", body: "把开关关掉放在 finally 里，即使断网也能再点保存。" },
        ],
      }],
      definition: { category: "交互", description: "在上一次操作结束前忽略相同操作。", learningGoal: "判断何时锁定和释放操作。", aliases: ["防重复点击"], prerequisites: ["异步等待"] },
      lesson: {
        concept: "请求去重", file: 1, note: 1,
        predict: "网络很慢时连续点两次保存，会发几次请求？", answer: "一次。第二次进入时 pending 已经为真。",
        explanation: "先标记请求正在进行，再等待接口返回。", challenge: "如果请求报错，用户还能再次点击吗？", solution: "能。finally 在成功和失败时都会执行。",
      },
    },
    {
      title: "等待接口返回",
      summary: "把请求返回给调用方，让页面知道什么时候可以再次点击。",
      files: [{
        path: "src/api.ts", startLine: 1,
        code: "import { post } from './http';\n\nexport function submit(title: string) {\n  return post('/tasks', { title });\n}",
        notes: [{ line: 4, title: "把执行结果传回去", body: "返回这个 Promise，外层的 await 才能等到请求完成。" }],
      }],
      definition: { category: "JavaScript", description: "调用方等待异步操作结束再执行下一步。", learningGoal: "识别丢失的返回值。", related: ["请求去重"] },
      lesson: {
        concept: "异步等待", file: 1, note: 1,
        predict: "如果去掉 return，页面能等到请求完成吗？", answer: "不能。页面会拿到 undefined，下一次点击就可能再次发送。",
        explanation: "return 把进行中的请求交给上一层，让它能等到结果。",
        challenge: "只把函数改成 async，仍然不返回也不等待请求，会有用吗？",
        solution: "没有。函数会提前结束。要返回这个请求，或者在函数里等待它完成。",
      },
    },
    {
      title: "检查保存结果",
      summary: "收到响应后，检查服务端是否真的保存成功。",
      files: [{
        path: "src/http.ts", startLine: 1,
        code: "export async function post(url: string, data: unknown) {\n  const response = await fetch(url, {\n    method: 'POST', body: JSON.stringify(data),\n  });\n  if (!response.ok) throw Error('保存失败');\n}",
        notes: [{ line: 5, title: "响应也可能带着错误", body: "服务端返回 500 时，请求仍能收到响应。这里明确抛出错误，避免外层误报成功。" }],
      }],
      definition: { category: "网络", description: "根据 HTTP 状态判断请求结果。", learningGoal: "区分网络失败和服务端错误。", prerequisites: ["异步等待"] },
      lesson: {
        concept: "HTTP 错误处理", file: 1, note: 1, predict: "收到 500 响应时，fetch 一定会抛错吗？",
        answer: "不会。还要检查 response.ok。", explanation: "收到响应和操作成功是两个判断。",
        challenge: "如果请求断网，没有响应，会执行这行检查吗？", solution: "不会。等待 fetch 时就会抛错。",
      },
    },
  ],
  architecture: {
    summary: "页面控制点击，接口层组织参数，请求层检查保存结果。",
    edges: [
      { from: 1, to: 2, file: 1, note: 2, label: "提交标题", symbol: "submit", data: "任务标题", result: "等待保存完成", verified: true },
      { from: 2, to: 3, file: 1, note: 1, label: "发送请求", symbol: "post", data: "地址和标题", result: "成功或抛出错误", verified: true },
    ],
    flows: [{ title: "保存一条任务", steps: [1, 2, 3] }],
  },
};

export default function LearningPreview() {
  return (
    <div className={css.frame} data-learning-preview="">
      <GuideDocument guide={sampleGuide} example />
    </div>
  );
}
