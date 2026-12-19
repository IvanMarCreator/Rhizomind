// Один экземпляр прямоугольника на связь или круг. Данные сцены хранятся
// в CSS-пикселях, а контуры и сглаживание рассчитываются в пикселях холста.
export const vertexShader = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 corner;
layout(location = 1) in uvec2 ids;
uniform highp sampler2D positions;
uniform vec2 viewport;
uniform float dpr;
uniform float lineWidth;
out vec2 offset;
flat out vec2 extent;

vec3 pointAt(uint id) {
  int stride = textureSize(positions, 0).x;
  ivec2 cell = ivec2(int(id) % stride, int(id) / stride);
  return texelFetch(positions, cell, 0).xyz * dpr;
}

void main() {
  vec3 a = pointAt(ids.x);
  vec2 center = a.xy;
  vec2 tangent = vec2(1.0, 0.0);
  extent = vec2(a.z);
  if (lineWidth > 0.0) {
    vec2 delta = pointAt(ids.y).xy - a.xy;
    float len = length(delta);
    if (len > 0.0) tangent = delta / len;
    center += 0.5 * delta;
    extent = 0.5 * vec2(len, lineWidth);
  }
  offset = corner * (extent + 0.5);
  vec2 normal = vec2(-tangent.y, tangent.x);
  vec2 pixel = center + tangent * offset.x + normal * offset.y;
  vec2 clip = (pixel / viewport * 2.0 - 1.0) * vec2(1.0, -1.0);
  gl_Position = vec4(clip, 0.0, 1.0);
}`;

// Доля покрытия пикселя с плоскими концами у связи. Учитываем обе границы
// даже для толщины меньше пикселя и совпавших при перетаскивании концов.
export const fragmentShader = `#version 300 es
precision highp float;
in vec2 offset;
flat in vec2 extent;
uniform float lineWidth;
uniform vec3 color;
out vec4 result;

void main() {
  float coverage;
  if (lineWidth > 0.0) {
    vec2 span = clamp(extent + 0.5 - abs(offset), vec2(0.0), min(vec2(1.0), 2.0 * extent));
    coverage = span.x * span.y;
  } else {
    coverage = clamp(extent.x + 0.5 - length(offset), 0.0, 1.0);
  }
  result = vec4(color, coverage);
}`;
