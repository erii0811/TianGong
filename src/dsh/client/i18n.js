/**
 * 天工 DSH Client 国际化底座（zh / en 双语字典 + 安全回退翻译器）
 * - 优先走 DSH `ctx.locale.bind(LOCALE_NAMESPACE)`，缺失 key 自动回退至内置字典，永不渲染裸 key。
 */

import { LOCALE_NAMESPACE } from '../shared/constants.mjs';
import zhMessages from '../../../locale/zh-CN.json' with { type: 'json' };
import enMessages from '../../../locale/en-US.json' with { type: 'json' };

export const zh = Object.freeze({ $locale: 'zh', ...zhMessages });
export const en = Object.freeze({ $locale: 'en', ...enMessages });

const DICTIONARIES = Object.freeze({ zh, en });
const TEMPLATE_RE = /\{(\w+)\}/g;

function normalizeLocaleTag(tag) {
  if (typeof tag !== 'string') return '';
  const trimmed = tag.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed === 'zh' || trimmed.startsWith('zh-')) return 'zh';
  if (trimmed === 'en' || trimmed.startsWith('en-')) return 'en';
  return 'en';
}

function resolveActiveLocale(ctx, bound) {
  const active = ctx?.locale?.getLocale?.()?.active;
  const normalizedActive = normalizeLocaleTag(active);
  if (normalizedActive) return normalizedActive;

  if (typeof bound === 'function') {
    try {
      const marker = bound('$locale');
      if (marker === 'zh' || marker === 'en') return marker;
    } catch {
      // Ignore bind failure on sentinel lookup and continue fallback chain.
    }
  }

  const navLanguage = typeof globalThis.navigator?.language === 'string'
    ? globalThis.navigator.language
    : '';
  const normalizedNav = normalizeLocaleTag(navLanguage);
  if (normalizedNav) return normalizedNav;

  return 'zh';
}

function humanizeMissingKey(key) {
  const lastSegment = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  const words = lastSegment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!words) return 'Label';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatTemplate(template, vars) {
  if (!vars || typeof vars !== 'object') return template;
  return template.replace(TEMPLATE_RE, (placeholder, name) => (
    Object.hasOwn(vars, name) ? String(vars[name]) : placeholder
  ));
}

/**
 * 向 DSH Client 注册天工双语字典，并返回幂等清理函数。
 * @param {object} ctx
 * @returns {() => void}
 */
export function registerTiangongLocale(ctx) {
  if (typeof ctx?.locale?.register !== 'function') {
    return () => {};
  }
  const dispose = ctx.locale.register(LOCALE_NAMESPACE, { zh, en });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (typeof dispose === 'function') {
      dispose();
    }
  };
}

/**
 * 创建带内置字典回退的翻译函数，确保缺失 key 时不渲染裸 key。
 * @param {object} ctx
 * @returns {(key: string, vars?: Record<string, unknown> | string) => string}
 */
export function createTranslator(ctx) {
  let cachedBound = typeof ctx?.locale?.bind === 'function'
    ? ctx.locale.bind(LOCALE_NAMESPACE)
    : null;

  return function translate(key, vars) {
    if (typeof key !== 'string' || !key) return '';

    if (typeof cachedBound !== 'function' && typeof ctx?.locale?.bind === 'function') {
      cachedBound = ctx.locale.bind(LOCALE_NAMESPACE);
    }

    let resolved;
    if (typeof cachedBound === 'function') {
      try {
        const candidate = cachedBound(key);
        if (typeof candidate === 'string' && candidate.length > 0 && candidate !== key) {
          resolved = candidate;
        }
      } catch {
        // Fall through to built-in dictionaries when host locale binding throws.
      }
    }

    if (resolved === undefined) {
      const lang = resolveActiveLocale(ctx, cachedBound);
      const primary = DICTIONARIES[lang] ?? zh;
      const secondary = lang === 'en' ? zh : en;
      resolved = primary[key] ?? secondary[key];
    }

    if (resolved === undefined) {
      if (typeof vars === 'string' && vars.length > 0) {
        return vars;
      }
      return humanizeMissingKey(key);
    }

    return formatTemplate(resolved, vars);
  };
}
