/**
 * The device directory: the nodes an initiator can dispatch to, as the
 * server's directory (link list-nodes / node-list) describes them. Pure
 * memory — there is no devices.json and no SSH device any more (v2): the
 * directory is filled from the node link and nowhere else.
 */
import { ErrorCode, RaoError } from "./protocol.js";

export interface DeviceRecord {
  id: string;
  host?: string;
  port?: number | null;
  user?: string;
  workspace?: string;
  maxConcurrentGoals?: number;
  transport?: "node";
  source?: "registry";
  online?: boolean;
  execution?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}

export class DeviceRegistry {
  private readonly devices = new Map<string, DeviceRecord>();

  constructor(private readonly label = "node directory") {}

  /** replace the directory with the server's answer */
  setNodes(records: DeviceRecord[]): void {
    this.devices.clear();
    for (const rec of records) {
      if (rec?.id) this.devices.set(rec.id, rec);
    }
  }

  listIds(): string[] {
    return [...this.devices.keys()].sort();
  }

  get(id: string): DeviceRecord | undefined {
    return this.devices.get(id);
  }

  require(id: string): DeviceRecord {
    const d = this.devices.get(id);
    if (!d) {
      throw new RaoError(
        ErrorCode.DeviceNotFound,
        `unknown deviceId: ${id} (not in the ${this.label})`,
      );
    }
    return d;
  }

  /** the honest execution matrix: what the directory says a node can do */
  async describeAll(): Promise<DeviceRecord[]> {
    return [...this.devices.values()].map((d) => ({
      ...d,
      execution: d.execution ?? { executor: true, is_agent: false, agent_claude: "unknown" },
    }));
  }
}
