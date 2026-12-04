# 将军训练台

在浏览器（iPad Safari / WebGPU）里训练 generals.io 的模仿学习模型。数据文件不在仓库里，打开页面后手动选择本机的 `games_top5000.jsonl.gz`。

- `sim.js` 模拟器与观测 · `gm.js` 模型/采样/训练/对局 · `app.js` 页面逻辑
- `webgpu-gradient.js` WebGPU 上 3×3 卷积的权重梯度（手写 WGSL） · `cpu-conv.js` CPU 后端用的稀疏卷积
- `tf.min.js` 是 TensorFlow.js 4.22.0（Apache-2.0），有一处 regenerator 兜底写法改成了 `globalThis`，以便在禁用 eval 的页面策略下运行；`tf-backend-webgpu.min.js` 为官方 WebGPU 后端

## 测速

点“测速”会在当前设备上，用同一批数据和同一组初始权重，依次计时几种卷积梯度实现。新实现必须先通过逐层数值校验才会参与计时，校验失败或 GPU 报错的会被跳过。最后自动把“卷积梯度”选成当前批大小下最快的一个。不同设备上结果会不同，以测速日志为准。

模型结构、输入输出、权重文件格式（`v2-mask`）与上一版相同，旧权重可以直接导入继续训练。
