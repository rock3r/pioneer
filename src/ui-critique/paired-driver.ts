import {
  type UiDevice,
  type UiDriver,
  UiDriverError,
  type UiDriverSource,
  type UiPlatform,
} from "./driver.js";

/** Joins drivers so that one reviewer can follow a flow from one device to the other. */
export function pairDrivers(drivers: readonly [UiDriver, UiDriver]): UiDriver {
  const [first, second] = drivers;
  const devices: readonly (UiDevice & { readonly driver: UiDriver })[] = drivers.map(
    (driver, index) => ({
      id: first.platform === second.platform ? `${driver.platform}-${index + 1}` : driver.platform,
      platform: driver.platform,
      description: driver.description,
      capabilities: driver.capabilities,
      driver,
    }),
  );
  let current: UiDriver = first;
  const open = new Set<UiDriver>(drivers);
  return {
    get platform() {
      return current.platform;
    },
    get capabilities() {
      return current.capabilities;
    },
    description: `${first.description}, used together with ${second.description}`,
    devices: devices.map(({ driver: _driver, ...device }) => device),
    get device() {
      return devices.find(({ driver }) => driver === current)?.id ?? "";
    },
    use(id) {
      const match = devices.find((device) => device.id === id);
      if (match === undefined) {
        throw new UiDriverError(
          "UI_CRITIQUE_DEVICE_UNKNOWN",
          `The devices are ${devices.map((device) => device.id).join(" and ")}`,
        );
      }
      current = match.driver;
    },
    async launch(start) {
      // A fresh start must reset both sides, or one would remember the other.
      if (start?.fresh !== true) return await current.launch(start);
      for (const driver of drivers) await driver.launch(start);
    },
    capture: async () => await current.capture(),
    tap: async (target, holdMs) => await current.tap(target, holdMs),
    type: async (text) => await current.type(text),
    key: async (key) => await current.key(key),
    scroll: async (target, delta) => await current.scroll(target, delta),
    swipe: async (from, to, durationMs) => await current.swipe(from, to, durationMs),
    back: async () => await current.back(),
    configure: async (environment) => await current.configure(environment),
    record: async (action) => await current.record(action),
    async close() {
      const failures: string[] = [];
      for (const driver of [...open]) {
        try {
          await driver.close();
          open.delete(driver);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push(message);
          // Only a failed restore is worth another attempt.
          if (!message.includes("UI_CRITIQUE_RESTORE_FAILED")) open.delete(driver);
        }
      }
      if (failures.length > 0) throw new Error(failures.join(" "));
    },
  };
}

type Source = UiDriverSource & { readonly platform: UiPlatform };

export function pairSources(first: Source, second: Source): Source {
  return {
    platform: first.platform,
    concurrent: first.concurrent && second.concurrent,
    identity: JSON.stringify([first.identity, second.identity]),
    async open() {
      const one = await first.open();
      try {
        return pairDrivers([one, await second.open()]);
      } catch (error) {
        await one.close().catch(() => {});
        throw error;
      }
    },
  };
}
