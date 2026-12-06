# How to evaluate agents in practice

Google Cloud Tech 的这期视频演示了怎样评估智能体。这里收录 13 张情景卡，每张配有原视频的一帧画面、一段原声、对应的完整英文句子、中文译文和双语拆解。两处自动字幕中的 *matrix* 已按原声分别校正为 *metrics* 和 *metric*。点击下面的时间可以返回原视频相应位置。[Google Cloud Tech 原视频](https://www.youtube.com/watch?v=vuBvf7ZRKTA)

在仓库根目录运行 `python3 scripts/sample_db.py` 即可从文本种子创建本机词库。再次运行会保留已经建立的词库和后来加入的收藏。词义和词形表含有 ECDICT 的词典资料，许可证随样例提供。[ECDICT 许可证](LICENSE-ECDICT.txt)

| 原片时间 | 学习词 | 画面 | 原声 |
| --- | --- | --- | --- |
| [2:56](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=176s) | trajectory | [截图](../assets/review-images/vuBvf7ZRKTA-0a6b8f0ae73c.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-176094-180639.m4a) |
| [3:00](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=180s) | reasoning | [截图](../assets/review-images/vuBvf7ZRKTA-e2c632cbbf4a.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-180685-183700.m4a) |
| [3:57](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=237s) | query | [截图](../assets/review-images/vuBvf7ZRKTA-b0b8fc91b267.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-237614-248399.m4a) |
| [4:33](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=273s) | arguments | [截图](../assets/review-images/vuBvf7ZRKTA-b4d2f0740378.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-273885-284610.m4a) |
| [5:11](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=311s) | trajectory | [截图](../assets/review-images/vuBvf7ZRKTA-ec093cb8cd78.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-311300-315880.m4a) |
| [5:16](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=316s) | criteria | [截图](../assets/review-images/vuBvf7ZRKTA-0b08387e5f66.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-316115-318140.m4a) |
| [5:18](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=318s) | metrics | [截图](../assets/review-images/vuBvf7ZRKTA-b05a5422e721.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-318705-322770.m4a) |
| [5:27](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=327s) | metric | [截图](../assets/review-images/vuBvf7ZRKTA-09121a83d9d2.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-327355-332230.m4a) |
| [6:00](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=360s) | threshold | [截图](../assets/review-images/vuBvf7ZRKTA-74fcbe19baea.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-360874-365989.m4a) |
| [6:15](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=375s) | overlap | [截图](../assets/review-images/vuBvf7ZRKTA-fe1b18d04299.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-375875-386359.m4a) |
| [6:42](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=402s) | nondeterministic | [截图](../assets/review-images/vuBvf7ZRKTA-15f9aa5eef23.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-402705-404915.m4a) |
| [10:08](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=608s) | episode | [截图](../assets/review-images/vuBvf7ZRKTA-6e9d9fa80825.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-608364-617289.m4a) |
| [10:17](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=617s) | pyramid | [截图](../assets/review-images/vuBvf7ZRKTA-6c2bbd6848ea.jpg) | [播放](../assets/sentence-audio/vuBvf7ZRKTA-617724-626049.m4a) |

音频索引以毫秒记录每个完整句子的起止时间，截图的 `atMs` 独立记录画面的取帧时间。词库种子单独保留原收藏在字幕中的定位，方便返回原片。[音频索引](../assets/sentence-audio/index.json) · [词库种子](agent-evaluation.json)
