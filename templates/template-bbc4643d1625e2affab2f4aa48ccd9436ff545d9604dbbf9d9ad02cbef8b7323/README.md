# Coursera 荣誉准则勾选 + reCAPTCHA 分流

打开 Coursera「Redeem Your Google AI Pro Trial」页面，勾选「我同意我会负责任地使用此 App。」复选框，随后点击 reCAPTCHA 复选框，通过 anchor 的 aria-checked 状态判断是「无感验证通过」（直接输出成功）还是「出现图片点选挑战」（截图题目区域交大模型识别后模拟点击并循环直至通过）。
