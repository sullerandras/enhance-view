// ==UserScript==
// @name         Cardmare Pixel Enhancer
// @namespace    enhance-view
// @version      0.5.1
// @description  Real-time xBRZ upscaling overlay for Cardmare: Descent (F2 cycles modes, Shift+F2 re-detects pixel scale, F3 toggles naive sampling, F4 saves raw frame)
// @match        https://*.cache.armorgames.com/files/games/cardmare-descent-*/*
// @match        https://html-classic.itch.zone/html/19778199/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const MODES = ['xbrz', 'smooth', 'off'];
  const MODE_LABELS = { xbrz: 'xBRZ', smooth: 'Smooth (sharp bilinear)', off: 'Original' };
  const HOTKEY = 'F2';
  const CAPTURE_HOTKEY = 'F4';
  const SIMPLE_HOTKEY = 'F3';
  const STORAGE_KEY = 'cardmare-enhancer-mode';
  const SIMPLE_STORAGE_KEY = 'cardmare-enhancer-simple';

  // ---------------------------------------------------------------------------
  // Shaders. Texture coordinates run top-down (y = 0 is the top row of the
  // source canvas), matching how the canvas is uploaded without FLIP_Y.
  //
  // Two passes:
  //  1. Downscale: the game canvas (e.g. 1280x720) is reduced to the native
  //     art resolution (e.g. 320x180). The game places some elements (e.g.
  //     tooltips) at half-art-pixel positions, so their pixels sit on a grid
  //     shifted by k/2. We therefore downscale four times, once per grid
  //     phase (no shift, shifted right, down, both), into the four quadrants
  //     of one atlas texture. Alpha records whether the k x k block was a
  //     single colour, i.e. whether that phase's grid fits there.
  //  2. Upscale (xBRZ or smooth): per output pixel, pick the phase whose grid
  //     fits best in the neighbourhood and upscale from that phase. Where no
  //     phase fits (scaled or rotated sprites), the game's own full-resolution
  //     pixels are shown instead.
  // ---------------------------------------------------------------------------

  // uFlipY = 1 when drawing to the screen; 0 when drawing into a texture, so
  // that row 0 of the texture is the top row of the image.
  const VERT = `
    attribute vec2 aPos;
    uniform float uFlipY;
    varying vec2 vTexCoord;
    void main() {
      vTexCoord = vec2(aPos.x * 0.5 + 0.5, 0.5 + mix(aPos.y, -aPos.y, uFlipY) * 0.5);
      gl_Position = vec4(aPos, 0.0, 1.0);
    }`;

  // Atlas layout: quadrant q (0/1 per axis) holds phase q, i.e. blocks whose
  // top-left canvas pixel is cell * k - q * floor(k/2). Each quadrant is
  // (native + 1) cells in size, as a shifted grid needs one extra cell.
  // Rendered via gl_FragCoord, so atlas row 0 = top row of the image.
  const FRAG_DOWNSCALE = `
    precision highp float;
    uniform sampler2D uOrig;
    uniform vec2 uOrigSize;
    uniform vec2 uNativeSize;
    uniform float uK;
    uniform float uSimple;

    vec3 texel(vec2 p) {
      p = clamp(p, vec2(0.0), uOrigSize - 1.0);
      return texture2D(uOrig, (p + 0.5) / uOrigSize).rgb;
    }

    void main() {
      vec2 t = floor(gl_FragCoord.xy);
      vec2 quad = step(uNativeSize + 1.0, t);
      vec2 cell = t - quad * (uNativeSize + 1.0);
      vec2 base = cell * uK - quad * floor(uK * 0.5);
      if (uSimple > 0.5) {
        // Naive mode: plain point sampling of the top-left pixel of each
        // unshifted block. The other phases are marked as never fitting, so
        // the upscaler always uses this one and never falls back to the
        // full-resolution frame.
        gl_FragColor = vec4(texel(base), 1.0 - max(quad.x, quad.y));
        return;
      }
      vec3 centre = texel(base + floor(uK * 0.5));
      float onGrid = 1.0;
      for (int y = 0; y < 8; y++) {
        if (float(y) >= uK) break;
        for (int x = 0; x < 8; x++) {
          if (float(x) >= uK) break;
          vec3 d = abs(texel(base + vec2(float(x), float(y))) - centre);
          if (d.r + d.g + d.b > 0.002) onGrid = 0.0;
        }
      }
      gl_FragColor = vec4(centre, onGrid);
    }`;

  // Sharp bilinear sampling of the full-resolution game canvas, used where
  // the art is off-grid. Shared by both upscalers.
  const GLSL_ORIG_SAMPLE = `
    uniform sampler2D uOrig;
    uniform vec2 uOrigSize;

    vec3 origTap(vec2 p) { return texture2D(uOrig, (p + 0.5) / uOrigSize).rgb; }

    vec3 sampleOrig(vec2 uv, vec2 outputSize) {
      vec2 scale = max(outputSize / uOrigSize, vec2(1.0));
      vec2 p = uv * uOrigSize - 0.5;
      vec2 i = floor(p);
      vec2 f = clamp((p - i - 0.5) * scale + 0.5, 0.0, 1.0);
      vec3 top = mix(origTap(i), origTap(i + vec2(1.0, 0.0)), f.x);
      vec3 bot = mix(origTap(i + vec2(0.0, 1.0)), origTap(i + vec2(1.0, 1.0)), f.x);
      return mix(top, bot, f.y);
    }`;

  // Phase selection, shared by both upscalers. choosePhase() sets gQuad (the
  // atlas quadrant to read) and gNat (continuous position in that phase's
  // native pixel grid); fetch() reads a native pixel of the chosen phase.
  // Ties go to the unshifted grid, which is checked first.
  const GLSL_PHASE = `
    uniform sampler2D uSource;   // atlas from the downscale pass
    uniform vec2 uSourceSize;    // native art size
    uniform float uK;

    vec2 gQuad;
    vec2 gNat;

    vec4 fetchQ(vec2 quad, vec2 c) {
      c = clamp(c, vec2(0.0), uSourceSize);
      return texture2D(uSource, (quad * (uSourceSize + 1.0) + c + 0.5) / (2.0 * (uSourceSize + 1.0)));
    }

    vec4 fetch(vec2 c) { return fetchQ(gQuad, c); }

    void choosePhase(vec2 uv) {
      vec2 canvasPos = uv * uOrigSize;
      float shift = floor(uK * 0.5);
      float bestScore = -1.0;
      for (int a = 0; a < 2; a++) {
        for (int b = 0; b < 2; b++) {
          vec2 quad = vec2(float(a), float(b));
          vec2 nat = (canvasPos + quad * shift) / uK;
          vec2 cell = floor(nat);
          // Fit of this grid around here; the pixel's own block counts double.
          float score = fetchQ(quad, cell).a;
          for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
              score += fetchQ(quad, cell + vec2(float(dx), float(dy))).a;
            }
          }
          if (score > bestScore + 0.5) {
            bestScore = score;
            gQuad = quad;
            gNat = nat;
          }
        }
      }
    }`;

  // Port of libretro's xbrz-freescale (xBRZ by Zenju, shader by Hyllian),
  // single pass, arbitrary output scale.
  const FRAG_XBRZ = `
    precision highp float;
    uniform vec2 uOutputSize;
    varying vec2 vTexCoord;
    ${GLSL_ORIG_SAMPLE}
    ${GLSL_PHASE}

    #define BLEND_NONE 0
    #define BLEND_NORMAL 1
    #define BLEND_DOMINANT 2
    #define LUMINANCE_WEIGHT 1.0
    #define EQUAL_COLOR_TOLERANCE (30.0 / 255.0)
    #define STEEP_DIRECTION_THRESHOLD 2.2
    #define DOMINANT_DIRECTION_THRESHOLD 3.6

    float DistYCbCr(vec3 pixA, vec3 pixB) {
      const vec3 w = vec3(0.2627, 0.6780, 0.0593);
      const float scaleB = 0.5 / (1.0 - 0.0593);
      const float scaleR = 0.5 / (1.0 - 0.2627);
      vec3 diff = pixA - pixB;
      float Y = dot(diff, w);
      float Cb = scaleB * (diff.b - Y);
      float Cr = scaleR * (diff.r - Y);
      return sqrt((LUMINANCE_WEIGHT * Y) * (LUMINANCE_WEIGHT * Y) + Cb * Cb + Cr * Cr);
    }

    bool IsPixEqual(vec3 pixA, vec3 pixB) {
      return DistYCbCr(pixA, pixB) < EQUAL_COLOR_TOLERANCE;
    }

    float get_left_ratio(vec2 center, vec2 origin, vec2 direction, vec2 scale) {
      vec2 P0 = center - origin;
      vec2 proj = direction * (dot(P0, direction) / dot(direction, direction));
      vec2 distv = P0 - proj;
      vec2 orth = vec2(-direction.y, direction.x);
      float side = sign(dot(P0, orth));
      float v = side * length(distv * scale);
      return smoothstep(-sqrt(2.0) / 2.0, sqrt(2.0) / 2.0, v);
    }

    #define eq(a, b) (a == b)
    #define neq(a, b) (a != b)
    #define P(x, y) fetch(cell + vec2(x, y)).rgb

    void main() {
      //  Input pixel mapping:  -|x|x|x|-
      //                        x|A|B|C|x
      //                        x|D|E|F|x
      //                        x|G|H|I|x
      //                        -|x|x|x|-
      choosePhase(vTexCoord);
      vec2 scale = uOutputSize / uSourceSize;
      vec2 pos = fract(gNat) - vec2(0.5, 0.5);
      vec2 cell = floor(gNat);

      vec3 A = P(-1., -1.);
      vec3 B = P( 0., -1.);
      vec3 C = P( 1., -1.);
      vec3 D = P(-1.,  0.);
      vec3 E = P( 0.,  0.);
      vec3 F = P( 1.,  0.);
      vec3 G = P(-1.,  1.);
      vec3 H = P( 0.,  1.);
      vec3 I = P( 1.,  1.);

      // blendResult mapping: x|y
      //                      w|z
      ivec4 blendResult = ivec4(BLEND_NONE);

      if (!((eq(E, F) && eq(H, I)) || (eq(E, H) && eq(F, I)))) {
        float dist_H_F = DistYCbCr(G, E) + DistYCbCr(E, C) + DistYCbCr(P(0., 2.), I) + DistYCbCr(I, P(2., 0.)) + 4.0 * DistYCbCr(H, F);
        float dist_E_I = DistYCbCr(D, H) + DistYCbCr(H, P(1., 2.)) + DistYCbCr(B, F) + DistYCbCr(F, P(2., 1.)) + 4.0 * DistYCbCr(E, I);
        bool dominantGradient = (DOMINANT_DIRECTION_THRESHOLD * dist_H_F) < dist_E_I;
        blendResult.z = ((dist_H_F < dist_E_I) && neq(E, F) && neq(E, H)) ? (dominantGradient ? BLEND_DOMINANT : BLEND_NORMAL) : BLEND_NONE;
      }

      if (!((eq(D, E) && eq(G, H)) || (eq(D, G) && eq(E, H)))) {
        float dist_G_E = DistYCbCr(P(-2., 1.), D) + DistYCbCr(D, B) + DistYCbCr(P(-1., 2.), H) + DistYCbCr(H, F) + 4.0 * DistYCbCr(G, E);
        float dist_D_H = DistYCbCr(P(-2., 0.), G) + DistYCbCr(G, P(0., 2.)) + DistYCbCr(A, E) + DistYCbCr(E, I) + 4.0 * DistYCbCr(D, H);
        bool dominantGradient = (DOMINANT_DIRECTION_THRESHOLD * dist_D_H) < dist_G_E;
        blendResult.w = ((dist_G_E > dist_D_H) && neq(E, D) && neq(E, H)) ? (dominantGradient ? BLEND_DOMINANT : BLEND_NORMAL) : BLEND_NONE;
      }

      if (!((eq(B, C) && eq(E, F)) || (eq(B, E) && eq(C, F)))) {
        float dist_E_C = DistYCbCr(D, B) + DistYCbCr(B, P(1., -2.)) + DistYCbCr(H, F) + DistYCbCr(F, P(2., -1.)) + 4.0 * DistYCbCr(E, C);
        float dist_B_F = DistYCbCr(A, E) + DistYCbCr(E, I) + DistYCbCr(P(0., -2.), C) + DistYCbCr(C, P(2., 0.)) + 4.0 * DistYCbCr(B, F);
        bool dominantGradient = (DOMINANT_DIRECTION_THRESHOLD * dist_B_F) < dist_E_C;
        blendResult.y = ((dist_E_C > dist_B_F) && neq(E, B) && neq(E, F)) ? (dominantGradient ? BLEND_DOMINANT : BLEND_NORMAL) : BLEND_NONE;
      }

      if (!((eq(A, B) && eq(D, E)) || (eq(A, D) && eq(B, E)))) {
        float dist_D_B = DistYCbCr(P(-2., 0.), A) + DistYCbCr(A, P(0., -2.)) + DistYCbCr(G, E) + DistYCbCr(E, C) + 4.0 * DistYCbCr(D, B);
        float dist_A_E = DistYCbCr(P(-2., -1.), D) + DistYCbCr(D, H) + DistYCbCr(P(-1., -2.), B) + DistYCbCr(B, F) + 4.0 * DistYCbCr(A, E);
        bool dominantGradient = (DOMINANT_DIRECTION_THRESHOLD * dist_D_B) < dist_A_E;
        blendResult.x = ((dist_D_B < dist_A_E) && neq(E, D) && neq(E, B)) ? (dominantGradient ? BLEND_DOMINANT : BLEND_NORMAL) : BLEND_NONE;
      }

      vec3 res = E;

      if (blendResult.z != BLEND_NONE) {
        float dist_F_G = DistYCbCr(F, G);
        float dist_H_C = DistYCbCr(H, C);
        bool doLineBlend = (blendResult.z == BLEND_DOMINANT ||
          !((blendResult.y != BLEND_NONE && !IsPixEqual(E, G)) || (blendResult.w != BLEND_NONE && !IsPixEqual(E, C)) ||
            (IsPixEqual(G, H) && IsPixEqual(H, I) && IsPixEqual(I, F) && IsPixEqual(F, C) && !IsPixEqual(E, I))));
        vec2 origin = vec2(0.0, 1.0 / sqrt(2.0));
        vec2 direction = vec2(1.0, -1.0);
        if (doLineBlend) {
          bool haveShallowLine = (STEEP_DIRECTION_THRESHOLD * dist_F_G <= dist_H_C) && neq(E, G) && neq(D, G);
          bool haveSteepLine = (STEEP_DIRECTION_THRESHOLD * dist_H_C <= dist_F_G) && neq(E, C) && neq(B, C);
          origin = haveShallowLine ? vec2(0.0, 0.25) : vec2(0.0, 0.5);
          direction.x += haveShallowLine ? 1.0 : 0.0;
          direction.y -= haveSteepLine ? 1.0 : 0.0;
        }
        vec3 blendPix = mix(H, F, step(DistYCbCr(E, F), DistYCbCr(E, H)));
        res = mix(res, blendPix, get_left_ratio(pos, origin, direction, scale));
      }

      if (blendResult.w != BLEND_NONE) {
        float dist_H_A = DistYCbCr(H, A);
        float dist_D_I = DistYCbCr(D, I);
        bool doLineBlend = (blendResult.w == BLEND_DOMINANT ||
          !((blendResult.z != BLEND_NONE && !IsPixEqual(E, A)) || (blendResult.x != BLEND_NONE && !IsPixEqual(E, I)) ||
            (IsPixEqual(A, D) && IsPixEqual(D, G) && IsPixEqual(G, H) && IsPixEqual(H, I) && !IsPixEqual(E, G))));
        vec2 origin = vec2(-1.0 / sqrt(2.0), 0.0);
        vec2 direction = vec2(1.0, 1.0);
        if (doLineBlend) {
          bool haveShallowLine = (STEEP_DIRECTION_THRESHOLD * dist_H_A <= dist_D_I) && neq(E, A) && neq(B, A);
          bool haveSteepLine = (STEEP_DIRECTION_THRESHOLD * dist_D_I <= dist_H_A) && neq(E, I) && neq(F, I);
          origin = haveShallowLine ? vec2(-0.25, 0.0) : vec2(-0.5, 0.0);
          direction.y += haveShallowLine ? 1.0 : 0.0;
          direction.x += haveSteepLine ? 1.0 : 0.0;
        }
        vec3 blendPix = mix(H, D, step(DistYCbCr(E, D), DistYCbCr(E, H)));
        res = mix(res, blendPix, get_left_ratio(pos, origin, direction, scale));
      }

      if (blendResult.y != BLEND_NONE) {
        float dist_B_I = DistYCbCr(B, I);
        float dist_F_A = DistYCbCr(F, A);
        bool doLineBlend = (blendResult.y == BLEND_DOMINANT ||
          !((blendResult.x != BLEND_NONE && !IsPixEqual(E, I)) || (blendResult.z != BLEND_NONE && !IsPixEqual(E, A)) ||
            (IsPixEqual(I, F) && IsPixEqual(F, C) && IsPixEqual(C, B) && IsPixEqual(B, A) && !IsPixEqual(E, C))));
        vec2 origin = vec2(1.0 / sqrt(2.0), 0.0);
        vec2 direction = vec2(-1.0, -1.0);
        if (doLineBlend) {
          bool haveShallowLine = (STEEP_DIRECTION_THRESHOLD * dist_B_I <= dist_F_A) && neq(E, I) && neq(H, I);
          bool haveSteepLine = (STEEP_DIRECTION_THRESHOLD * dist_F_A <= dist_B_I) && neq(E, A) && neq(D, A);
          origin = haveShallowLine ? vec2(0.25, 0.0) : vec2(0.5, 0.0);
          direction.y -= haveShallowLine ? 1.0 : 0.0;
          direction.x -= haveSteepLine ? 1.0 : 0.0;
        }
        vec3 blendPix = mix(F, B, step(DistYCbCr(E, B), DistYCbCr(E, F)));
        res = mix(res, blendPix, get_left_ratio(pos, origin, direction, scale));
      }

      if (blendResult.x != BLEND_NONE) {
        float dist_D_C = DistYCbCr(D, C);
        float dist_B_G = DistYCbCr(B, G);
        bool doLineBlend = (blendResult.x == BLEND_DOMINANT ||
          !((blendResult.w != BLEND_NONE && !IsPixEqual(E, C)) || (blendResult.y != BLEND_NONE && !IsPixEqual(E, G)) ||
            (IsPixEqual(C, B) && IsPixEqual(B, A) && IsPixEqual(A, D) && IsPixEqual(D, G) && !IsPixEqual(E, A))));
        vec2 origin = vec2(0.0, -1.0 / sqrt(2.0));
        vec2 direction = vec2(-1.0, 1.0);
        if (doLineBlend) {
          bool haveShallowLine = (STEEP_DIRECTION_THRESHOLD * dist_D_C <= dist_B_G) && neq(E, C) && neq(F, C);
          bool haveSteepLine = (STEEP_DIRECTION_THRESHOLD * dist_B_G <= dist_D_C) && neq(E, G) && neq(H, G);
          origin = haveShallowLine ? vec2(0.0, -0.25) : vec2(0.0, -0.5);
          direction.x -= haveShallowLine ? 1.0 : 0.0;
          direction.y += haveSteepLine ? 1.0 : 0.0;
        }
        vec3 blendPix = mix(D, B, step(DistYCbCr(E, B), DistYCbCr(E, D)));
        res = mix(res, blendPix, get_left_ratio(pos, origin, direction, scale));
      }

      if (fetch(cell).a < 0.5) res = sampleOrig(vTexCoord, uOutputSize);
      gl_FragColor = vec4(res, 1.0);
    }`;

  // Sharp bilinear: nearest-neighbour inside each pixel, a one-output-pixel
  // wide linear blend at pixel edges. Removes the uneven-pixel look of
  // non-integer scaling without blurring.
  const FRAG_SMOOTH = `
    precision highp float;
    uniform vec2 uOutputSize;
    varying vec2 vTexCoord;
    ${GLSL_ORIG_SAMPLE}
    ${GLSL_PHASE}

    void main() {
      choosePhase(vTexCoord);
      vec2 scale = uOutputSize / uSourceSize;
      vec2 p = gNat - 0.5;
      vec2 i = floor(p);
      vec2 f = clamp((p - i - 0.5) * scale + 0.5, 0.0, 1.0);
      vec3 top = mix(fetch(i).rgb, fetch(i + vec2(1.0, 0.0)).rgb, f.x);
      vec3 bot = mix(fetch(i + vec2(0.0, 1.0)).rgb, fetch(i + vec2(1.0, 1.0)).rgb, f.x);
      vec3 res = mix(top, bot, f.y);
      if (fetch(floor(gNat)).a < 0.5) res = sampleOrig(vTexCoord, uOutputSize);
      gl_FragColor = vec4(res, 1.0);
    }`;

  function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('Shader compile failed: ' + gl.getShaderInfoLog(s));
    }
    return s;
  }

  function link(gl, fragSrc) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fragSrc));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('Program link failed: ' + gl.getProgramInfoLog(p));
    }
    const u = {};
    for (const name of ['uFlipY', 'uSource', 'uSourceSize', 'uOutputSize', 'uOrig', 'uOrigSize', 'uK', 'uNativeSize', 'uSimple']) {
      u[name] = gl.getUniformLocation(p, name);
    }
    return { program: p, u };
  }

  function createTexture(gl) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  // Renders `source` (canvas/image) onto `canvas` with the given mode.
  // nativeW/nativeH: the game's real art resolution.
  function createRenderer(canvas) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error('WebGL not available for the overlay');

    const programs = { xbrz: link(gl, FRAG_XBRZ), smooth: link(gl, FRAG_SMOOTH) };
    const downscale = link(gl, FRAG_DOWNSCALE);

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const origTex = createTexture(gl);  // full-resolution game frame
    const atlasTex = createTexture(gl); // native art for 4 grid phases + fit mask
    const fbo = gl.createFramebuffer();
    let atlasFor = '';

    return {
      render(source, nativeW, nativeH, mode, simple) {
        const prog = programs[mode];
        if (!prog) return;
        const origW = source.width, origH = source.height;
        const k = origW / nativeW;
        const atlasW = 2 * (nativeW + 1), atlasH = 2 * (nativeH + 1);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, origTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

        // Pass 1: downscale into the atlas.
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, atlasTex);
        if (atlasFor !== nativeW + 'x' + nativeH) {
          atlasFor = nativeW + 'x' + nativeH;
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlasW, atlasH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, atlasTex, 0);
        }
        gl.bindTexture(gl.TEXTURE_2D, null); // not sampled while it is the render target
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, atlasW, atlasH);
        gl.useProgram(downscale.program);
        gl.uniform1f(downscale.u.uFlipY, 0);
        gl.uniform1i(downscale.u.uOrig, 0);
        gl.uniform2f(downscale.u.uOrigSize, origW, origH);
        gl.uniform2f(downscale.u.uNativeSize, nativeW, nativeH);
        gl.uniform1f(downscale.u.uK, k);
        gl.uniform1f(downscale.u.uSimple, simple ? 1 : 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Pass 2: upscale to the screen.
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, atlasTex);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.useProgram(prog.program);
        gl.uniform1f(prog.u.uFlipY, 1);
        gl.uniform1i(prog.u.uSource, 1);
        gl.uniform2f(prog.u.uSourceSize, nativeW, nativeH);
        gl.uniform1i(prog.u.uOrig, 0);
        gl.uniform2f(prog.u.uOrigSize, origW, origH);
        gl.uniform1f(prog.u.uK, k);
        gl.uniform2f(prog.u.uOutputSize, canvas.width, canvas.height);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
    };
  }

  // Finds how many screen pixels one art pixel covers (e.g. 4 for 320x180
  // art drawn on a 1280x720 canvas). Returns 0 if the frame has too little
  // detail to tell (e.g. a dark loading screen), 1 if no clean integer scale
  // fits.
  //
  // Every colour edge of k-times scaled art sits at a multiple of k. We count
  // edges along sampled rows and columns, and pick the largest k for which
  // (nearly) all edges are on its grid. Too few edges in total means
  // "unknown", because a sparse frame can line up with a too-coarse grid by
  // chance.
  //
  // Off-grid content (particles, scaled/rotated sprites) adds off-grid edges
  // for every k alike, so a fixed threshold would then fall back to a too
  // small k. Instead k is also accepted when it is only modestly worse than
  // its largest divisor: a wrong, too-coarse k is ~50% off-grid while its
  // divisor stays near zero, whereas noise raises both by similar amounts.
  const SCALE_CANDIDATES = [8, 6, 5, 4, 3, 2];
  const MIN_EDGES = 3000;
  const MAX_OFF_GRID = 0.06;       // clean frame: accept outright
  const MAX_NOISY_OFF_GRID = 0.25; // noisy frame: accept if close to divisor
  const probe = document.createElement('canvas');
  function detectPixelScale(source) {
    const w = source.width, h = source.height;
    if (!w || !h) return 0;
    probe.width = w;
    probe.height = h;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0);
    const d = new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer);

    const ks = SCALE_CANDIDATES.filter((k) => w % k === 0 && h % k === 0);
    const onGrid = new Map(ks.map((k) => [k, 0]));
    let edges = 0;
    const countEdge = (pos) => {
      edges++;
      for (const k of ks) if (pos % k === 0) onGrid.set(k, onGrid.get(k) + 1);
    };
    for (let y = 1; y < h; y += 3) {
      for (let x = 1, row = y * w; x < w; x++) if (d[row + x] !== d[row + x - 1]) countEdge(x);
    }
    for (let x = 1; x < w; x += 3) {
      for (let y = 1; y < h; y++) if (d[y * w + x] !== d[(y - 1) * w + x]) countEdge(y);
    }
    if (edges < MIN_EDGES) return 0;

    const offGrid = (k) => (edges - onGrid.get(k)) / edges;
    for (const k of ks) {
      const off = offGrid(k);
      if (off <= MAX_OFF_GRID) return k;
      const divisor = ks.find((d) => d < k && k % d === 0);
      if (divisor && off <= MAX_NOISY_OFF_GRID && off <= 2 * offGrid(divisor) + 0.01) return k;
    }
    return 1;
  }

  window.CardmareEnhancer = { createRenderer, detectPixelScale, MODES, MODE_LABELS };
  if (window.__ENHANCER_TEST__) return;

  // ---------------------------------------------------------------------------
  // Live overlay. WebGL games clear their canvas after each frame is shown, so
  // we wrap requestAnimationFrame and copy the canvas right after the game's
  // own frame callback has drawn into it.
  //
  // The game does not draw on every animation frame (GameMaker caps its frame
  // rate, while rAF can run at 120 Hz), so copying unconditionally picks up
  // cleared, black frames and makes the overlay flicker. We therefore:
  //  - ask for preserveDrawingBuffer so the last drawn frame stays readable,
  //  - watch the game's draw calls and only re-render when it actually drew.
  // ---------------------------------------------------------------------------

  const drawnCanvases = new WeakSet();

  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (this.id !== 'cardmare-enhancer-overlay' && /webgl/.test(type)) {
      attrs = Object.assign({}, attrs, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  for (const proto of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!proto) continue;
    for (const name of ['clear', 'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      const orig = proto.prototype[name];
      if (typeof orig !== 'function') continue;
      proto.prototype[name] = function () {
        drawnCanvases.add(this.canvas);
        return orig.apply(this, arguments);
      };
    }
  }

  let mode = 'xbrz';
  try { mode = localStorage.getItem(STORAGE_KEY) || mode; } catch (e) { /* storage unavailable */ }
  if (!MODES.includes(mode)) mode = 'xbrz';

  // F3: naive sampling (every k-th pixel, no grid phases, no fallback).
  let simple = false;
  try { simple = localStorage.getItem(SIMPLE_STORAGE_KEY) === '1'; } catch (e) { /* storage unavailable */ }

  let game = null;
  let overlay = null;
  let renderer = null;
  let pixelScale = 0;
  let lastDetect = 0;
  let detectedFor = '';
  let failed = false;
  let lastLayout = '';

  // The art resolution is fixed for a given canvas size, but single frames
  // can mislead detection: scaled/rotated sprites, particles and zooming
  // banners break the grid (suggesting a smaller scale), and nearly empty
  // frames can fit a coarser grid by chance. So the scale only ever goes up,
  // only after several checks on different frames agree, and the result is
  // remembered per canvas size so the next session starts with it.
  const SCALE_STORAGE_PREFIX = 'cardmare-enhancer-scale:';
  let candidate = 0;
  let candidateHits = 0;

  function loadSavedScale(sizeKey) {
    try { return parseInt(localStorage.getItem(SCALE_STORAGE_PREFIX + sizeKey), 10) || 0; } catch (e) { return 0; }
  }

  function updatePixelScale(k, sizeKey) {
    if (k <= pixelScale || k < 2) return;
    if (k === candidate) candidateHits++;
    else { candidate = k; candidateHits = 1; }
    if (candidateHits < (pixelScale ? 3 : 2)) return;
    pixelScale = k;
    candidate = 0;
    candidateHits = 0;
    try { localStorage.setItem(SCALE_STORAGE_PREFIX + sizeKey, String(k)); } catch (e) { /* storage unavailable */ }
  }

  function resetPixelScale() {
    try { localStorage.removeItem(SCALE_STORAGE_PREFIX + detectedFor); } catch (e) { /* storage unavailable */ }
    pixelScale = 0;
    candidate = 0;
    candidateHits = 0;
    lastDetect = 0;
    lastLayout = '';
  }

  // True when position, size, zoom or mode changed since the last render.
  function layoutChanged(rect) {
    const key = [rect.left, rect.top, rect.width, rect.height, window.devicePixelRatio, mode].join();
    if (key === lastLayout) return false;
    lastLayout = key;
    return true;
  }

  function findGameCanvas() {
    let best = null;
    for (const c of document.querySelectorAll('canvas')) {
      if (c === overlay) continue;
      if (!best || c.width * c.height > best.width * best.height) best = c;
    }
    return best;
  }

  function ensureOverlay() {
    if (overlay) return;
    overlay = document.createElement('canvas');
    overlay.id = 'cardmare-enhancer-overlay';
    Object.assign(overlay.style, {
      position: 'fixed', pointerEvents: 'none', zIndex: '2147483646',
      margin: '0', padding: '0', border: '0', display: 'none',
    });
    document.documentElement.appendChild(overlay);
    renderer = createRenderer(overlay);
  }

  function renderOverlay() {
    if (failed) return;
    if (!game || !game.isConnected) game = findGameCanvas();
    if (!game) return;
    ensureOverlay();

    const rect = game.getBoundingClientRect();
    if (mode === 'off' || rect.width < 1 || rect.height < 1 || isGamePaused()) {
      overlay.style.display = 'none';
      lastLayout = '';
      return;
    }

    // Only re-render after the game drew a new frame. Otherwise the canvas
    // may be cleared, and the overlay simply keeps showing its last image.
    const freshFrame = drawnCanvases.has(game);
    drawnCanvases.delete(game);
    const moved = layoutChanged(rect);
    if (!freshFrame && !moved) return;

    const now = performance.now();
    const sizeKey = game.width + 'x' + game.height;
    if (sizeKey !== detectedFor) {
      detectedFor = sizeKey;
      pixelScale = loadSavedScale(sizeKey);
      candidate = 0;
      candidateHits = 0;
      lastDetect = 0;
    }
    if (freshFrame && now - lastDetect > (pixelScale ? 3000 : 500)) {
      lastDetect = now;
      updatePixelScale(detectPixelScale(game), sizeKey);
    }
    // Until the pixel grid is known, leave the original visible.
    if (pixelScale < 2) {
      overlay.style.display = 'none';
      lastLayout = '';
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (overlay.width !== w) overlay.width = w;
    if (overlay.height !== h) overlay.height = h;
    const s = overlay.style;
    s.left = rect.left + 'px';
    s.top = rect.top + 'px';
    s.width = rect.width + 'px';
    s.height = rect.height + 'px';
    s.opacity = getComputedStyle(game).opacity;
    s.display = 'block';

    renderer.render(game, game.width / pixelScale, game.height / pixelScale, mode, simple);
  }

  // When the page loses focus/visibility, the GameMaker page template pauses
  // the game: it stops drawing, greys out the canvas (class "paused") and
  // shows an HTML pause menu with a Resume button. The overlay must not cover
  // that. The game draws nothing while paused, so the rAF hook cannot react;
  // we watch the DOM instead. After resuming, the next frame shows it again.
  function isGamePaused() {
    if (game && game.classList.contains('paused')) return true;
    const menu = document.getElementById('pauseMenuContainer');
    return !!menu && !menu.hidden;
  }

  new MutationObserver(() => {
    if (overlay && isGamePaused()) {
      overlay.style.display = 'none';
      lastLayout = '';
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });

  const origRAF = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function (cb) {
    return origRAF(function (t) {
      try {
        cb(t);
      } finally {
        try {
          renderOverlay();
        } catch (e) {
          failed = true;
          if (overlay) overlay.style.display = 'none';
          console.error('[Cardmare Enhancer] disabled:', e);
        }
      }
    });
  };

  let toast = null;
  let toastTimer = 0;
  function showToast(text) {
    if (!toast) {
      toast = document.createElement('div');
      Object.assign(toast.style, {
        position: 'fixed', left: '50%', top: '12px', transform: 'translateX(-50%)',
        zIndex: '2147483647', pointerEvents: 'none', padding: '6px 12px',
        background: 'rgba(0,0,0,0.75)', color: '#fff', font: '14px system-ui, sans-serif',
        borderRadius: '6px',
      });
      document.documentElement.appendChild(toast);
    }
    toast.textContent = text;
    toast.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 1500);
  }

  // F4: save the game's raw, unfiltered frame as a PNG (for troubleshooting).
  window.addEventListener('keydown', (e) => {
    if (e.key !== CAPTURE_HOTKEY || !game) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    game.toBlob((blob) => {
      if (!blob) { showToast('Enhancer: capture failed'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `cardmare-raw-${game.width}x${game.height}-${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      showToast(`Enhancer: saved raw frame (scale ${pixelScale}x)`);
    });
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key !== SIMPLE_HOTKEY) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    simple = !simple;
    try { localStorage.setItem(SIMPLE_STORAGE_KEY, simple ? '1' : '0'); } catch (err) { /* storage unavailable */ }
    showToast('Enhancer: ' + (simple ? 'naive sampling (every k-th pixel)' : 'grid-aware sampling'));
  }, true);

  window.addEventListener('keydown', (e) => {
    if (e.key !== HOTKEY) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.shiftKey) {
      // Shift+F2: forget the detected pixel scale and detect it again.
      resetPixelScale();
      showToast('Enhancer: re-detecting pixel scale…');
      return;
    }
    mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
    try { localStorage.setItem(STORAGE_KEY, mode); } catch (err) { /* storage unavailable */ }
    const scaleInfo = game && pixelScale >= 2
      ? ` (canvas ${game.width}x${game.height}, ${pixelScale}x → art ${game.width / pixelScale}x${game.height / pixelScale})`
      : ' (pixel scale not detected yet)';
    showToast('Enhancer: ' + MODE_LABELS[mode] + scaleInfo);
  }, true);
})();
