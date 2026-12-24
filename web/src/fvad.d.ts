declare module '@echogarden/fvad-wasm' {
  type FvadModule = {
    HEAP16: Int16Array
    _malloc(bytes: number): number
    _fvad_new(): number
    _fvad_free(handle: number): void
    _fvad_set_sample_rate(handle: number, rate: number): number
    _fvad_set_mode(handle: number, mode: number): number
    _fvad_process(handle: number, samples: number, count: number): number
  }
  export default function initialize(config: { locateFile(path: string): string }): Promise<FvadModule>
}
