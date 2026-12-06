// OBS が閉じているときに1回だけ実行: LoL 用プロファイルのモニター先を今の VB-CABLE の ID へ合わせる（autopilot も OBS 起動前に自動で行う）
import { syncMonitorToCable } from "../src/server/castroute.js";
console.log(await syncMonitorToCable());
console.log(await syncMonitorToCable());
