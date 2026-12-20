# RUGVERSE-PRO

繁體中文多人創幣／模擬交易遊戲原型。

## Render 設定
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`
- Root Directory: 留空
- Environment Variables:
  - `ADMIN_PASSWORD`: 自訂管理員密碼
  - `ADMIN_START_BALANCE`: `1000000000`

管理員首次登入帳號為 `creator`，密碼為 `ADMIN_PASSWORD` 的值。

## 重要限制
這是可部署測試的原型。玩家、餘額、代幣及成交資料目前存在記憶體中，服務重啟或休眠後會重置；免費 Render 方案不適合保存正式遊戲資料。此版本尚未實作真正 K 線資料庫、槓桿／強平、持久化、完整風控或真實資產交易。請勿投入真實資金。
