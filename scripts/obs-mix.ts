import type { OBSWebSocket } from "obs-websocket-js";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { connect, LOL_NAME, OBS_DIR, stamp } from "./obs-common.js";
import { assertLolLoaded } from "./obs-setup.js";

export async function applyBroadcastMix(obs: OBSWebSocket, game = "GAME_LIVE", cast = "CASTER") {
  async function filter(sourceName: string, filterName: string, filterKind: string, filterSettings: Record<string, string | number>) {
    const { filters } = await obs.call("GetSourceFilterList", { sourceName });
    const existing = filters.find((item) => item.filterName === filterName);
    if (!existing) {
      await obs.call("CreateSourceFilter", { sourceName, filterName, filterKind, filterSettings });
    } else {
      if (existing.filterKind !== filterKind) throw new Error(`${sourceName}: filter name already in use (${filterName})`);
      await obs.call("SetSourceFilterSettings", { sourceName, filterName, filterSettings });
      if (!existing.filterEnabled) await obs.call("SetSourceFilterEnabled", { sourceName, filterName, filterEnabled: true });
    }
  }
  await filter(cast, "LoL Caster Compressor", "compressor_filter", {
    ratio: 2.5, threshold: -18, attack_time: 8, release_time: 120, output_gain: 2,
  });
  await filter(cast, "LoL Caster Limiter", "limiter_filter", { threshold: -5, release_time: 90 });
  // 日本語中継を声と声以外に分けて測ると、話している間の差は中央値で約20〜25 LU（平時 8.7〜26.4、交戦 22.8〜33.0）。
  // 2026-11-21 の練習録画は 8.1 LU（10%点 1.3）で、ゲーム音に声が埋もれていた。下の値で同じ録画を作り直すと 19.7 LU（10%点 12.4）。
  // リプレイの音（REPLAY）も解説の下に入るので、生のゲーム音と同じ扱いにする。
  const { inputs } = await obs.call("GetInputList");
  for (const inputName of [game, "REPLAY"].filter((name) => inputs.some((input) => input.inputName === name))) {
    await filter(inputName, "LoL Caster Ducking", "compressor_filter", {
      sidechain_source: cast, ratio: 4, threshold: -30, attack_time: 45, release_time: 420, output_gain: 0,
    });
    await obs.call("SetInputVolume", { inputName, inputVolumeDb: -9 });
  }
  await obs.call("SetInputVolume", { inputName: cast, inputVolumeDb: 0 });
}

if (import.meta.main) {
  const obs = await connect(5000);
  try {
    await assertLolLoaded(obs);
    const [rec, stream] = await Promise.all([obs.call("GetRecordStatus"), obs.call("GetStreamStatus")]);
    if (rec.outputActive || stream.outputActive) throw new Error("OBS is recording or streaming");
    const backup = join(ROOT, "backup", `lol-mix-${stamp()}`);
    mkdirSync(backup, { recursive: true });
    copyFileSync(join(OBS_DIR, "basic", "scenes", LOL_NAME + ".json"), join(backup, LOL_NAME + ".json"));
    await applyBroadcastMix(obs);
    for (const inputName of ["CASTER", "GAME_LIVE", "REPLAY"]) {
      const [volume, filters] = await Promise.all([
        obs.call("GetInputVolume", { inputName }),
        obs.call("GetSourceFilterList", { sourceName: inputName }),
      ]);
      console.log(JSON.stringify({ input: inputName, db: volume.inputVolumeDb, filters: filters.filters }));
    }
    console.log(backup);
  } finally {
    await obs.disconnect();
  }
  process.exit(0);
}
