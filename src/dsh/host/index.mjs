/**
 * 天工 DSH Host 插件入口（M0）
 * - 遵循 DSH Cordis 标准插件契约：仅注入最小必需服务 ['connection']。
 * - 通过 ctx.effect 注册健康探针 RPC 并在卸载/禁用时自动清理路由。
 */

import { HOST_PLUGIN_NAME } from '../shared/constants.mjs';
import { installProbeRpc } from '../rpc/probe-rpc.mjs';

export const name = HOST_PLUGIN_NAME;
export const inject = ['connection'];

/**
 * 构造可注入测试替身（internals）的 Host 插件实例，便于单测与 M1/M2 扩展。
 * @param {{ installProbeRpc?: Function }} [internals]
 */
export function createTiangongHostPlugin(internals = {}) {
  const safeInternals = internals && typeof internals === 'object' ? internals : {};
  const startProbeRpc = safeInternals.installProbeRpc ?? installProbeRpc;

  return Object.freeze({
    name,
    inject,
    apply(ctx, config = {}) {
      const safeConfig = config && typeof config === 'object' ? config : {};

      const installOnce = () => {
        let disposed = false;
        let disposeProbe = startProbeRpc(ctx, safeConfig);
        return () => {
          if (disposed) return;
          disposed = true;
          const fn = disposeProbe;
          disposeProbe = null;
          if (typeof fn === 'function') {
            fn();
          }
        };
      };

      if (typeof ctx?.effect === 'function') {
        ctx.effect(installOnce, 'tiangong-dsh: probe rpc');
        return undefined;
      }

      return installOnce();
    },
  });
}

/**
 * DSH Cordis Host 插件标准启动入口。
 * @param {object} ctx
 * @param {object} [config]
 */
export function apply(ctx, config = {}) {
  return createTiangongHostPlugin().apply(ctx, config);
}
