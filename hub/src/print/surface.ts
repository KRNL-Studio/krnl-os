import type { Field } from './fieldFormat';
import { FIELD } from './fieldFormat';
import { HILLS, hillOutlines, NOISE, noiseGrid } from './noise';
import { VERTEX } from './shaders';

/* One canvas, one shader. It only knows how to compile, draw and give everything back; print.ts decides when. */

type Parallel = { COMPLETION_STATUS_KHR: number } | null;

/** Whether the shader is ready: `null` while the browser is still compiling. */
type Compiled = boolean | null;

/** What a surface draws: a fragment shader and the pictures it looks things up in. All of them have the noise. */
export type Plate = {
  fragment: string;
  /** The mark's own field, or the outlines of the hills. */
  picture?: 'field' | 'hills';
  /** For a plate that keeps more than that on the graphics card, from unit 1. Called with the shader in use, once it is ready and
   *  again after the graphics card gave the canvas back. */
  load?(gl: WebGL2RenderingContext, uniform: (name: string) => WebGLUniformLocation | null): void;
  /** Called before each frame, for a picture that has changed since the last one. */
  refresh?(gl: WebGL2RenderingContext): void;
};

/** WebGL worked out by the processor. Some browsers hand it over although they are asked not to. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;
function onProcessor(gl: WebGL2RenderingContext): boolean {
  const name = String(gl.getParameter(gl.RENDERER));
  if (!/^webkit/i.test(name)) return SOFTWARE.test(name);
  // Chromium and Safari say no more than that, unless they are asked like this.
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info !== null && SOFTWARE.test(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)));
}

export class Surface<V extends object> {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly plate: Plate;
  private parallel: Parallel = null;
  private program: WebGLProgram | null = null;
  private shaders: WebGLShader[] = [];
  private buffer: WebGLBuffer | null = null;
  private textures: WebGLTexture[] = [];
  private places = new Map<string, WebGLUniformLocation | null>();
  private compiled: Compiled = null;
  private fence: WebGLSync | null = null;

  private constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, plate: Plate) {
    this.canvas = canvas;
    this.gl = gl;
    this.plate = plate;
  }

  /** A surface on a canvas of its own, or null where there is no WebGL2 or only a slow software one. `insist` takes that one too. */
  static create<V extends object>(page: Document, plate: Plate, insist = false): Surface<V> | null {
    const canvas = page.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      failIfMajorPerformanceCaveat: !insist,
      powerPreference: 'high-performance',
    });
    return gl && (insist || !onProcessor(gl)) ? new Surface(canvas, gl, plate) : null;
  }

  /** Hand the shader and the field to the graphics card. Nothing here waits for the answer. */
  prepare(field: Field | null) {
    const { gl } = this;
    this.release();
    // Asked for each time: one from before the graphics card was taken away no longer works.
    this.parallel = gl.getExtension('KHR_parallel_shader_compile');
    const program = gl.createProgram();
    this.program = program;
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, this.plate.fragment],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) continue;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      this.shaders.push(shader);
    }
    gl.bindAttribLocation(program, 0, 'p');
    gl.linkProgram(program);

    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.texture(0, gl.LINEAR, gl.REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, NOISE, NOISE, 0, gl.RED, gl.UNSIGNED_BYTE, noiseGrid());
    if (field) {
      this.texture(1, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, FIELD.width, FIELD.height, 0, gl.RED, gl.FLOAT, field.distance);
      this.texture(2, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, FIELD.width, FIELD.height, 0, gl.RG, gl.UNSIGNED_BYTE, field.along);
    } else if (this.plate.picture === 'hills') {
      this.texture(1, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, HILLS.points, 2, 0, gl.RGBA, gl.FLOAT, hillOutlines());
    }
  }

  private texture(unit: number, filter: number, wrap: number = this.gl.CLAMP_TO_EDGE) {
    const { gl } = this;
    const texture = gl.createTexture();
    this.textures.push(texture);
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  }

  /** Put a mark in the graphics card's queue, behind everything asked of it so far. */
  mark() {
    const { gl } = this;
    gl.deleteSync(this.fence);
    this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
  }

  /** Whether the graphics card has got as far as the mark. */
  passed(): boolean {
    const { gl, fence } = this;
    return !fence || gl.isContextLost() || gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED;
  }

  /** Ask whether the shader is ready, without waiting where the browser can answer that. */
  check(): Compiled {
    const { gl, program } = this;
    if (this.compiled !== null || !program) return this.compiled;
    if (this.parallel && !gl.getProgramParameter(program, this.parallel.COMPLETION_STATUS_KHR) && !gl.isContextLost())
      return null;
    this.compiled = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS));
    if (!this.compiled) {
      if (!gl.isContextLost())
        console.warn(
          'A print could not be drawn',
          gl.getProgramInfoLog(program),
          ...this.shaders.map((s) => gl.getShaderInfoLog(s)),
        );
      return false;
    }
    gl.useProgram(program);
    const { picture } = this.plate;
    const pictures = ['noise', ...(picture === 'field' ? ['distance', 'along'] : picture === 'hills' ? ['hills'] : [])];
    pictures.forEach((name, unit) => gl.uniform1i(this.place(name), unit));
    this.plate.load?.(gl, (name) => this.place(name));
    return true;
  }

  /** Use the shader once on a single pixel. Some browsers finish building it only then, and that is better done out of sight. */
  warm() {
    const { gl, canvas } = this;
    canvas.width = canvas.height = 1;
    gl.viewport(0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Draw one frame. A change of size happens here, with the frame that fills it, so the canvas is never seen empty. */
  draw(width: number, height: number, ratio: number, values: Partial<V>) {
    const { gl, canvas } = this;
    this.plate.refresh?.(gl);
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
    gl.uniform2f(this.place('res'), w, h);
    gl.uniform1f(this.place('dpr'), ratio);
    for (const [name, value] of Object.entries(values) as [string, number | readonly number[]][]) {
      const place = this.place(name);
      if (!place) continue;
      if (typeof value === 'number') gl.uniform1f(place, value);
      else if (value.length === 2) gl.uniform2f(place, value[0], value[1]);
      else if (value.length === 3) gl.uniform3f(place, value[0], value[1], value[2]);
      else gl.uniform4f(place, value[0], value[1], value[2], value[3]);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** `center` in the values is `uCenter` in the shader. */
  private place(name: string) {
    let place = this.places.get(name);
    if (place === undefined) {
      place = this.program && this.gl.getUniformLocation(this.program, `u${name[0].toUpperCase()}${name.slice(1)}`);
      this.places.set(name, place);
    }
    return place;
  }

  private release() {
    const { gl } = this;
    for (const texture of this.textures) gl.deleteTexture(texture);
    for (const shader of this.shaders) gl.deleteShader(shader);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.program);
    gl.deleteSync(this.fence);
    this.forget();
  }

  /** The graphics card was taken away, and everything on it went too. There is nothing to draw with until `prepare`. */
  forget() {
    this.compiled = null;
    this.textures = [];
    this.shaders = [];
    this.buffer = null;
    this.program = null;
    this.fence = null;
    this.places.clear();
  }

  /** Give the graphics card everything back at once, rather than when the browser next tidies up. */
  dispose() {
    this.release();
    this.canvas.remove();
    // Before the context goes: without one a canvas keeps its size, and every picture of that size, until the browser tidies up.
    this.canvas.width = this.canvas.height = 1;
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
