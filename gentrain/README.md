# 将军训练台

在浏览器（iPad Safari / WebGPU）里训练 generals.io 的模仿学习模型。数据文件不在仓库里，打开页面后手动选择本机的 `games_top5000.jsonl.gz`。

- `sim.js` 模拟器与观测 · `gm.js` 模型/采样/训练/对局 · `app.js` 页面逻辑
- `tf.min.js` 是 TensorFlow.js 4.22.0（Apache-2.0），有一处 regenerator 兜底写法改成了 `globalThis`，以便在禁用 eval 的页面策略下运行；`tf-backend-webgpu.min.js` 为官方 WebGPU 后端
