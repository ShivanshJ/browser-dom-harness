export interface DemoAppContext { doc: Document; win: Window; seed?: number; }
export interface MountedDemoApp {
  navigate(path: string): void;
  dispose(): void;
  getState(): unknown;
  reset(seed?: number): void;
}
export interface DemoAppDefinition {
  id: string; name: string; tagline: string; samplePrompts: string[];
  mount(container: HTMLElement, ctx: DemoAppContext): MountedDemoApp;
}
