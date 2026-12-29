# 本机知识点检索资源

Best 随桌面端提供 [BAAI 的中文 BGE small v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) 的 [Xenova ONNX 转换版](https://huggingface.co/Xenova/bge-small-zh-v1.5)。模型和分词器来自 [ModelScope 镜像](https://modelscope.cn/models/Xenova/bge-small-zh-v1.5)，下载时的修订号为 `08d7186b7de51be7c12444137221ad96825593d6`。上游说明保存在 README.md。

| 文件 | SHA-256 |
| --- | --- |
| model_quantized.onnx | `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc` |
| tokenizer.json | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |

本目录附有 [FlagEmbedding](https://github.com/FlagOpen/FlagEmbedding/blob/master/LICENSE)、[ONNX Runtime 1.23.2](https://github.com/microsoft/onnxruntime/tree/v1.23.2)、@huggingface/tokenizers 和 Graphology 的许可及 ONNX Runtime 第三方声明。更新时一并核对权重、分词器和许可。模型只在本机运行，输出 512 维单位向量。
