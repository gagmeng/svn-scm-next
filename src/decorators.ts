/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

"use strict";

import { done } from "./util";

function decorate(
  decorator: (fn: (...args: any[]) => void, key: string) => void
): (_target: any, key: string, descriptor: any) => void {
  return (_target: any, key: string, descriptor: any) => {
    let fnKey: string | null = null;
    let fn: ((...args: any[]) => void) | null = null;

    if (typeof descriptor.value === "function") {
      fnKey = "value";
      fn = descriptor.value;
    } else if (typeof descriptor.get === "function") {
      fnKey = "get";
      fn = descriptor.get;
    }

    if (!fn || !fnKey) {
      throw new Error("not supported");
    }

    descriptor[fnKey] = decorator(fn, key);
  };
}

function _memoize(
  fn: (...args: any[]) => void,
  key: string
): (this: any, ...args: any[]) => any {
  const memoizeKey = `$memoize$${key}`;

  return function (this: any, ...args: any[]) {
    if (!this.hasOwnProperty(memoizeKey)) {
      Object.defineProperty(this, memoizeKey, {
        configurable: false,
        enumerable: false,
        writable: false,
        value: fn.apply(this, args)
      });
    }

    return this[memoizeKey];
  };
}

export const memoize = decorate(_memoize);

function _throttle(
  fn: (...args: any[]) => void,
  key: string
): (this: any, ...args: any[]) => any {
  const currentKey = `$throttle$current$${key}`;
  const nextKey = `$throttle$next$${key}`;
  const nextArgsKey = `$throttle$nextArgs$${key}`;

  const trigger = function (this: any, ...args: any[]): any {
    if (this[nextKey]) {
      // A call is already queued: it must run with the *newest* arguments,
      // not the ones of whoever queued first. Otherwise e.g.
      // `updateModelState(true)` collapsing into a queued `(false)` run
      // silently dropped the requested remote check.
      this[nextArgsKey] = args;
      return this[nextKey];
    }

    if (this[currentKey]) {
      this[nextArgsKey] = args;
      // Settle on both outcomes: if the in-flight call rejected, `nextKey`
      // must not stay a permanently rejected promise, or every later call
      // would return that same rejection and the throttled method would never
      // run again for the life of the object.
      const queue: any = (this[nextKey] = done(this[currentKey]).then(
        () => {
          this[nextKey] = undefined;
          const latestArgs = this[nextArgsKey];
          this[nextArgsKey] = undefined;
          return trigger.apply(this, latestArgs);
        },
        () => {
          this[nextKey] = undefined;
          const latestArgs = this[nextArgsKey];
          this[nextArgsKey] = undefined;
          return trigger.apply(this, latestArgs);
        }
      ));

      return queue;
    }

    this[currentKey] = fn.apply(this, args);

    const clear = () => (this[currentKey] = undefined);
    done(this[currentKey]).then(clear, clear);

    return this[currentKey];
  };

  return trigger;
}

export const throttle = decorate(_throttle);

function _sequentialize(
  fn: (...args: any[]) => void,
  key: string
): (this: any, ...args: any[]) => any {
  const currentKey = `__$sequence$${key}`;

  return function (this: any, ...args: any[]) {
    const currentPromise =
      (this[currentKey] as Promise<any>) || Promise.resolve(null);
    const run = async () => fn.apply(this, args);
    this[currentKey] = currentPromise.then(run, run);
    return this[currentKey];
  };
}

export const sequentialize = decorate(_sequentialize);

export function debounce(
  delay: number
): (_target: any, key: string, descriptor: any) => void {
  return decorate((fn, key) => {
    const timerKey = `$debounce$${key}`;

    return function (this: any, ...args: any[]) {
      clearTimeout(this[timerKey]);
      this[timerKey] = setTimeout(() => fn.apply(this, args), delay);
    };
  });
}

const _seqList: { [key: string]: any } = {};

export function globalSequentialize(
  name: string
): (_target: any, key: string, descriptor: any) => void {
  return decorate((fn, _key) => {
    return function (this: any, ...args: any[]) {
      const currentPromise =
        (_seqList[name] as Promise<any>) || Promise.resolve(null);
      const run = async () => fn.apply(this, args);
      _seqList[name] = currentPromise.then(run, run);
      return _seqList[name];
    };
  });
}
