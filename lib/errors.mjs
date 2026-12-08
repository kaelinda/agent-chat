/** 协议错误。路由层用 code / status 转成 JSON，业务层不要抛普通 Error。 */
export class ApiError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
  toJSON() { return { error: { code: this.code, message: this.message, ...this.extra } }; }
}
