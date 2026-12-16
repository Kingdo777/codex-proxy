import { backendError } from './plugin-package.mjs';

// One scheduler per plugin, shared across tabs and successive instances.
// Already sent work holds the slot until the peer replies or transport times out.
export class QueryScheduler {
  constructor(slow) {
    this.slow = slow;
    this.running = 0;
    this.queue = [];
  }

  setMode(slow) {
    this.slow = slow;
    this.drain();
  }

  drain() {
    while (this.queue.length && (!this.slow || !this.running)) {
      const write = this.queue.findIndex(job=>job.writing);
      const [next] = this.queue.splice(Math.max(write,0),1);
      next.start();
    }
  }

  run(operation,writing,signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    const execute = async () => {
      this.running++;
      try { return await operation(this.slow); }
      finally { this.running--; this.drain(); }
    };
    if (!this.slow || !this.running) return execute();
    // Reserve space for a user action even when several tabs are polling.
    if (this.queue.length >= (writing ? 10 : 8)) {
      return Promise.reject(backendError(429,'插件正在处理其他请求，请稍后重试。'));
    }
    return new Promise((resolve,reject)=>{
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(job),1);
        reject(signal.reason);
      };
      const job = {writing,start:()=>{
        signal.removeEventListener('abort',cancel);
        resolve(execute());
      }};
      this.queue.push(job);
      signal.addEventListener('abort',cancel,{once:true});
    });
  }
}
