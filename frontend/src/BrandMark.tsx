import type { SVGProps } from 'react';

/**
 * 品牌标识（望风起）—— 风字形
 *
 * 侧边栏、浏览器标签、窗口/任务栏图标共用同一份字形。
 * 之前侧边栏用 lucide 的 Wind，favicon 却是另一套 M 形笔画，两处不一致；
 * 统一到「风」这一版。
 */
export function BrandMark({ size = 24, ...rest }: { size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d="M9.8 4.4A2 2 0 1 1 11 8H2" />
      <path d="M17.5 8a2.5 2.5 0 1 1 2 4H2" />
      <path d="M12.8 19.6A2 2 0 1 0 14 16H2" />
    </svg>
  );
}
