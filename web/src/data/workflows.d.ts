export interface Step { name: string; task: string; opts: Record<string, string[]>; op: string; fn: (upstream: any, input: string, config: string[]) => unknown; key: string; fault: string; hint: string }
export interface Workflow { page: number; name: string; goal: string; example: string; steps: Step[] }
export const scenarios: Workflow[]
/** [name, goal, first label, second label, first default, second default, check]. A label with | separators lists choices. */
export type Exercise = [string, string, string, string, string | number, string | number, (a: any, b: any) => [boolean, string]]
export const miniData: Exercise[]
