import type { KitConfig } from "./config.js";
import type { JsonObject } from "./types.js";
export interface DoctorOptions {
    offline?: boolean;
}
export declare function runDoctor(config: KitConfig, options?: DoctorOptions): Promise<JsonObject>;
