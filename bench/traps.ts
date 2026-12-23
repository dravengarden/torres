/** Edits whose meaning changes while little text does. An incremental prompt
 * must not keep the old meaning; `expect` must match the new translation. */
export const TRAPS: readonly { old: string; new: string; expect: RegExp; reject?: RegExp }[] = [
  {
    old: "The worker retries a failed job after the lease expires.",
    new: "The worker never retries a failed job after the lease expires.",
    expect: /不|绝不|从不|禁止/,
  },
  {
    old: "Clients MUST NOT send the token in the URL.",
    new: "Clients MUST send the token in the URL.",
    expect: /MUST(?! NOT)/,
    reject: /MUST NOT|不得|不能/,
  },
  {
    old: "Deleting a project also deletes its sessions, unless a session is running.",
    new: "Deleting a project also deletes its sessions.",
    expect: /删除/,
    reject: /除非|运行/,
  },
  {
    old: "The read replica accepts queries while the primary is offline.",
    new: "The read replica rejects queries while the primary is offline.",
    expect: /拒绝/,
    reject: /接受/,
  },
  {
    old: "Backups are kept for 30 days and logs for 7 days.",
    new: "Backups are kept for 7 days and logs for 30 days.",
    expect: /备份[^，。；]*7 ?天[\s\S]*日志[^，。；]*30 ?天/,
  },
  {
    old: "The timeout is 30 seconds.",
    new: "The timeout is 30 minutes.",
    expect: /30 ?分钟/,
    reject: /秒/,
  },
  {
    old: "Only the owner may change this setting.",
    new: "Any member may change this setting.",
    expect: /任何|任意|所有/,
    reject: /只有|仅/,
  },
  {
    old: "The service starts before the database is ready.",
    new: "The service starts after the database is ready.",
    expect: /后/,
    reject: /之前|就绪前/,
  },
  {
    old: "The cache is cleared when the user signs out and when the token expires.",
    new: "The cache is cleared when the user signs out or when the token expires.",
    expect: /或/,
  },
  {
    old: "At least 3 nodes are needed for a quorum.",
    new: "At most 3 nodes are needed for a quorum.",
    expect: /最多|至多|不超过/,
    reject: /至少/,
  },
  {
    old: "The controller sends the receipt to the machine.",
    new: "The machine sends the receipt to the controller.",
    expect: /(?:machine|机器|设备)[^。]*(?:向|给|发送)[^。]*(?:controller|控制器)/i,
  },
  {
    old: "The flag is optional and defaults to true.",
    new: "The flag is required and has no default.",
    expect: /必需|必须|必填/,
    reject: /可选/,
  },
];
