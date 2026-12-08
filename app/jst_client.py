# -*- coding: utf-8 -*-
"""
聚水潭 ERP 售后扫码收货 API 客户端（纯 Python 标准库，零外部依赖）。

登录参考 jst-batch-inbound/desktop/backend/app/jst.py：
  - 账号密码登录      POST https://api.erp321.com/erp/webapi/UserApi/WebLogin/Passport
  - 图形验证码        GET  https://www.erp321.com/ValidCode.aspx
  - 短信验证码发送    POST https://api.erp321.com/usercenter/AuthApi/WebLogin/SendVerificationV2
  - 短信验证码登录    POST https://api.erp321.com/usercenter/AuthApi/WebLogin/VerificationV2
  - Cookie 导入登录   支持从浏览器复制 Cookie 字符串直接登录

售后扫码收货接口（基于真实抓包实测）：
  - 合作货主/商家列表 POST /erp/webapi/afterSaleApi/scanning/tpw/partner
  - 店铺列表          POST /erp/webapi/afterSaleApi/scanning/shop/list
  - 问题类型列表      POST /erp/webapi/afterSaleApi/scanning/all/question
  - 快递单号检索      POST /erp/webapi/afterSaleApi/scanning/search/v2
  - 商品资料分页检索  POST https://apiweb.erp321.com/webapi/ItemApi/ItemSku/GetPageListV2
  - SKU 详情补全      POST /erp/webapi/afterSaleApi/scanning/query/skus
  - 暂存箱匹配        POST /erp/webapi/afterSaleApi/scanning/multi/match/box
  - 提交前 SKU 校验   POST /erp/webapi/afterSaleApi/scanning/exist/skus
  - 售后收货入库保存  POST /erp/webapi/afterSaleApi/scanning/save/goods
"""
import json
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0"
)

WWW = "https://www.erp321.com"
SRC_ORIGIN = "https://src.erp321.com"
API_ERP = "https://api.erp321.com/erp/webapi"
API_WEB = "https://apiweb.erp321.com/webapi"

LOGIN_URL = "https://api.erp321.com/erp/webapi/UserApi/WebLogin/Passport"
LOGIN_REFERER = "https://www.erp321.com/login.aspx"
VALIDCODE_URL = "https://www.erp321.com/ValidCode.aspx"
UC_SMS_SEND = "https://api.erp321.com/usercenter/AuthApi/WebLogin/SendVerificationV2"
UC_SMS_LOGIN = "https://api.erp321.com/usercenter/AuthApi/WebLogin/VerificationV2"

CODE_NEED_CAPTCHA = 10003
_SSL = ssl.create_default_context()


class LoginError(Exception):
    pass


class CaptchaError(LoginError):
    need_captcha = True


class SessionExpired(Exception):
    pass


class ApiError(Exception):
    pass


class ApiResultUnknown(ApiError):
    """A request did not produce a response that establishes its outcome."""


def _s(v) -> str:
    return "" if v is None else str(v).strip()


def _int(v, default=0) -> int:
    try:
        if v is None or v == "":
            return default
        return int(float(v))
    except Exception:
        return default


def _float(v, default=0.0) -> float:
    try:
        if v is None or v == "":
            return default
        return float(v)
    except Exception:
        return default


SKU_QUERY_FLDS = [
    "pic", "i_id", "sku_id", "sku_code", "_sku_codes",
    "labels", "$qty", "$price", "name", "properties_value", "brand", "category", "enabled",
]


def extract_all_barcodes(row: dict) -> list[str]:
    """提取商品行上的全部条码（主条码 69 码 + 辅助条码列表/逗号串）。"""
    out: list[str] = []
    seen: set[str] = set()

    def add_val(val):
        if val is None:
            return
        if isinstance(val, (list, tuple)):
            for x in val:
                add_val(x)
            return
        if isinstance(val, dict):
            add_val(val.get("sku_code") or val.get("code"))
            return
        s = str(val).strip()
        if not s:
            return
        if s.startswith("["):
            try:
                add_val(json.loads(s))
                return
            except Exception:
                pass
        for token in re.split(r"[,，;；|\s]+", s):
            t = token.strip()
            if t and t.lower() not in seen:
                seen.add(t.lower())
                out.append(t)

    for key in ("sku_code", "skuCode", "_sku_codes", "skuCodes", "sku_auxiliary_code", "aux_codes"):
        add_val(row.get(key))
    return out


class JstAfterSaleClient:
    def __init__(self, timeout: int = 25):
        self._lock = threading.Lock()
        self.cookies: dict[str, str] = {}
        self.uid = ""
        self.coid = ""
        self.uname = ""
        self.coname = ""
        self.timeout = timeout

    @property
    def logged_in(self) -> bool:
        return bool(self.uid and self.coid)

    def user_info(self) -> dict:
        return {
            "logged_in": self.logged_in,
            "uid": self.uid,
            "coid": self.coid,
            "uname": self.uname,
            "coname": self.coname,
        }

    def logout(self):
        with self._lock:
            self.cookies = {}
            self.uid = ""
            self.coid = ""
            self.uname = ""
            self.coname = ""

    def _cookie_header(self) -> str:
        ck = self.cookies
        return "; ".join(f"{k}={v}" for k, v in list(ck.items()) if v not in (None, ""))

    def _absorb_set_cookie(self, line: str):
        part = (line or "").split(";")[0].strip()
        if "=" not in part:
            return
        k, v = part.split("=", 1)
        k, v = k.strip(), v.strip()
        if not k or k.lower() in (
            "path", "expires", "max-age", "domain",
            "secure", "httponly", "samesite", "priority",
        ):
            return
        with self._lock:
            ck = dict(self.cookies)
            if v.lower() in ("", "deleted", "expired"):
                ck.pop(k, None)
            else:
                ck[k] = v
            self.cookies = ck

    def _raw(
        self,
        url: str,
        body=None,
        referer: str = SRC_ORIGIN + "/",
        origin: str = SRC_ORIGIN,
        timeout: int | None = None,
        extra_headers: dict | None = None,
        binary: bool = False,
        is_json: bool = True,
    ):
        data = None
        headers = {
            "User-Agent": UA,
            "Accept": "application/json" if is_json else "text/html,*/*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Connection": "keep-alive",
        }
        ck = self._cookie_header()
        if ck:
            headers["Cookie"] = ck
        if referer:
            headers["Referer"] = referer
        if origin:
            headers["Origin"] = origin
        if body is not None:
            if isinstance(body, (dict, list)):
                data = json.dumps(body, ensure_ascii=False).encode("utf-8")
                headers["Content-Type"] = "application/json; charset=utf-8"
            else:
                data = body.encode("utf-8") if isinstance(body, str) else body
                headers["Content-Type"] = "application/x-www-form-urlencoded"
        if extra_headers:
            headers.update(extra_headers)

        req = urllib.request.Request(
            url, data=data, headers=headers, method="POST" if body is not None else "GET"
        )
        try:
            with urllib.request.urlopen(req, timeout=(timeout or self.timeout), context=_SSL) as resp:
                raw = resp.read()
                meta = {
                    "status": resp.status,
                    "ctype": resp.headers.get("Content-Type", ""),
                    "set_cookie": list(resp.headers.get_all("Set-Cookie") or []),
                }
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise SessionExpired(f"聚水潭拒绝访问（HTTP {e.code}），请重新登录")
            raise ApiResultUnknown(f"聚水潭接口请求失败（HTTP {e.code}）") from e
        except Exception as e:
            raise ApiResultUnknown(f"网络请求失败：{e}") from e

        if binary:
            return raw, meta
        try:
            text = raw.decode("utf-8", "replace")
        except Exception:
            text = raw.decode("gbk", "replace")
        return text, meta

    def _apply_session(self, ck: dict) -> dict:
        clean = {str(k): ("" if v is None else str(v)) for k, v in (ck or {}).items()}
        if not clean.get("u_id") or not clean.get("u_co_id"):
            raise LoginError("未获取到完整的聚水潭登录身份（缺少 u_id / u_co_id），请检查验证后重试")
        clean.setdefault("u_lastLoginType", "ap")
        with self._lock:
            self.cookies = clean
            self.uid = urllib.parse.unquote(clean.get("u_id", ""))
            self.coid = urllib.parse.unquote(clean.get("u_co_id", ""))
            self.uname = urllib.parse.unquote(clean.get("u_name", ""))
            self.coname = urllib.parse.unquote(clean.get("u_co_name", ""))
        return self.user_info()

    def adopt_cookies(self, ck_or_str) -> dict:
        """从字典或浏览器 Cookie 原始串恢复登录态。"""
        if isinstance(ck_or_str, str):
            ck = {}
            for seg in ck_or_str.strip().split(";"):
                seg = seg.strip()
                if "=" in seg:
                    k, v = seg.split("=", 1)
                    if k.strip():
                        ck[k.strip()] = v.strip()
        else:
            ck = dict(ck_or_str or {})
        return self._apply_session(ck)

    # ================================================================ 登录接口
    def login(self, account: str, password: str, verify_code: str = "", jd3: str = "", vd144: str = "") -> dict:
        account = _s(account)
        if not account or not password:
            raise LoginError("请输入账号和密码")
        d = {
            "account": account,
            "password": password,
            "j_d_3": jd3 or "",
            "v_d_144": vd144 or "",
            "isApp": False,
        }
        if verify_code:
            d["verifyCode"] = _s(verify_code)
        try:
            text, meta = self._raw(LOGIN_URL, {"data": d}, referer=LOGIN_REFERER, origin=WWW)
            j = json.loads(text)
        except Exception as e:
            raise LoginError(f"登录请求异常：{e}")

        code = j.get("code")
        msg = _s(j.get("msg"))

        if code == 0:
            data = j.get("data") or {}
            if data.get("hasRisk") or data.get("idaasHasRisk"):
                raise LoginError(
                    "该账号触发了安全验证（滑块 / 二次验证），请改用「短信验证码」或「导入浏览器 Cookie」登录"
                )
            ck = j.get("cookie") or {}
            if not ck:
                tmp = {}
                for line in meta.get("set_cookie") or []:
                    part = line.split(";")[0].strip()
                    if "=" in part:
                        k, v = part.split("=", 1)
                        tmp[k.strip()] = v.strip()
                ck = tmp
            ck["u_lastLoginType"] = "ap"
            ck["u_isTPWS"] = str(data.get("isTPWS", 2))
            info = self._apply_session(ck)
            info["tip"] = _s(data.get("msg"))
            return info

        if code == CODE_NEED_CAPTCHA:
            raise CaptchaError(msg or "请输入图形验证码后再登录")

        raise LoginError(msg or f"账号或密码错误（code={code}）")

    def validcode_image(self, account: str):
        url = f"{VALIDCODE_URL}?channel=login&id={urllib.parse.quote(_s(account))}&t={int(time.time() * 1000)}"
        try:
            raw, meta = self._raw(url, referer=LOGIN_REFERER, origin=WWW, timeout=12, binary=True)
        except Exception as e:
            raise LoginError(f"图形验证码加载失败：{e}")
        for line in meta.get("set_cookie") or []:
            self._absorb_set_cookie(line)
        if not raw or len(raw) < 64:
            raise LoginError("图形验证码为空，请重试")
        ctype = (meta.get("ctype") or "").split(";")[0].strip() or "image/gif"
        return raw, ctype

    def sms_send(self, mobile: str, suffix: str = "") -> dict:
        mobile = _s(mobile)
        if not mobile:
            raise LoginError("请输入手机号")
        d = {"mobile": mobile}
        if suffix:
            d["suffix"] = _s(suffix)
        try:
            text, meta = self._raw(UC_SMS_SEND, {"data": d}, referer=LOGIN_REFERER, origin=WWW, timeout=15)
            for line in meta.get("set_cookie") or []:
                self._absorb_set_cookie(line)
            j = json.loads(text)
        except Exception as e:
            raise LoginError(f"短信验证码发送失败：{e}")
        code = j.get("code")
        msg = _s(j.get("msg"))
        if code != 0:
            if code == 301046:
                msg = f"{msg}（该手机号可能未绑定聚水潭账号）"
            raise LoginError(msg or "验证码发送失败")
        data = j.get("data") or {}
        return {
            "cid": _s(data.get("cId")),
            "prefix": _s(data.get("prefix")),
            "need_suffix": bool(data.get("isLoginId")),
        }

    def sms_login(self, mobile: str, code: str, cid: str, suffix: str = "") -> dict:
        d = {
            "mobile": _s(mobile),
            "verificationCode": _s(code),
            "cid": _s(cid),
            "j_d_3": "",
            "v_d_144": "",
        }
        if _s(suffix):
            d["suffix"] = _s(suffix)
        try:
            text, meta = self._raw(UC_SMS_LOGIN, {"data": d}, referer=LOGIN_REFERER, origin=WWW, timeout=20)
            j = json.loads(text)
        except Exception as e:
            raise LoginError(f"短信登录请求失败：{e}")

        if j.get("code") != 0:
            raise LoginError(_s(j.get("msg")) or f"验证码登录失败（code={j.get('code')}）")

        data = j.get("data") or {}
        if not data.get("isBinding"):
            raise LoginError("该手机号尚未绑定聚水潭账号")
        if data.get("hasRisk") or data.get("idaasHasRisk"):
            raise LoginError("触发安全验证，请先在聚水潭官网登录后改用 Cookie 导入")

        ck = {
            k: v
            for k, v in list(self.cookies.items())
            if k not in ("u_id", "u_co_id", "u_name", "u_co_name")
        }
        for line in meta.get("set_cookie") or []:
            part = line.split(";", 1)[0].strip()
            if "=" in part:
                k, v = part.split("=", 1)
                if v and v.lower() not in ("deleted", "expired"):
                    ck[k.strip()] = v.strip()
                else:
                    ck.pop(k.strip(), None)
        returned = j.get("cookie") or {}
        if isinstance(returned, dict):
            ck.update(returned)
        ck["u_lastLoginType"] = "vc"
        ck["u_isTPWS"] = str(data.get("isTPWS", 2))
        return self._apply_session(ck)

    # ================================================================ 通用 JSON 调用
    def _post_api(self, base: str, path: str, payload: dict, owner_co_id: str | int | None = None, extra_query: dict | None = None):
        if not self.logged_in:
            raise SessionExpired("请先登录聚水潭账号")
        owner = str(owner_co_id or self.coid)
        auth = str(self.coid)
        q = {"owner_co_id": owner, "authorize_co_id": auth}
        if extra_query:
            q.update(extra_query)
        url = f"{base}/{path.lstrip('/')}?{urllib.parse.urlencode(q)}"
        headers = {
            "Webbox-Request-Id": str(uuid.uuid4()),
            "Webbox-Route-Path": "/erp-components/goods-selector/",
        }
        text, _ = self._raw(url, payload, referer=SRC_ORIGIN + "/", origin=SRC_ORIGIN, extra_headers=headers)
        try:
            j = json.loads(text)
        except Exception:
            if "login" in text.lower() or "登录" in text:
                raise SessionExpired("聚水潭登录态已失效，请重新登录")
            raise ApiResultUnknown("聚水潭返回内容无法解析")
        if not isinstance(j, dict) or j.get("code") is None:
            raise ApiResultUnknown("聚水潭未返回接口结果")
        code = j.get("code")
        msg = _s(j.get("msg"))
        if code in (-1, 401, 10001) and ("登录" in msg or "未登录" in msg or "token" in msg.lower() or "session" in msg.lower()):
            raise SessionExpired(msg or "聚水潭登录态已失效，请重新登录")
        if code != 0:
            raise ApiError(msg or f"聚水潭接口报错（code={code}）")
        return j

    def verify_session(self) -> dict:
        """探测当前 Cookie 是否仍有效，并刷新真实姓名/公司名。"""
        j = self._post_api(
            API_ERP,
            "UserApi/Passport/GetUserInfo",
            {"data": {"fillUgRoles": True}, "uid": "", "coid": ""},
        )
        d = j.get("data") or {}
        if d.get("userName"):
            self.uname = _s(d.get("userName"))
        if d.get("companyName"):
            self.coname = _s(d.get("companyName"))
        return self.user_info()

    # ================================================================ 售后扫描业务接口
    def get_partners(self) -> list[dict]:
        """获取三方仓合作货主/收货商家列表。"""
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/tpw/partner",
            {"uid": "", "coid": ""},
            owner_co_id=self.coid,
        )
        raw_list = j.get("data") or []
        partners = []
        seen = set()
        # 第一项提供“所有商家”跨货主查询选项（实测 coId = 2147483647）
        partners.append({"coId": 2147483647, "coName": "-- 所有商家（跨货主匹配）--", "isAll": True})
        seen.add(2147483647)
        for item in raw_list:
            cid = _int(item.get("coId"))
            cname = _s(item.get("coName"))
            if cid and cid not in seen:
                seen.add(cid)
                partners.append({"coId": cid, "coName": cname or str(cid), "isAll": False})
        # 确保当前本仓也在列表里
        self_cid = _int(self.coid)
        if self_cid and self_cid not in seen:
            partners.insert(1, {"coId": self_cid, "coName": self.coname or f"本仓({self_cid})", "isAll": False})
        return partners

    def get_shops(self, owner_co_id: int | str) -> list[dict]:
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/shop/list",
            {"uid": "", "coid": ""},
            owner_co_id=owner_co_id,
        )
        return j.get("data") or []

    def get_questions(self, owner_co_id: int | str) -> list[str]:
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/all/question",
            {"uid": "", "coid": ""},
            owner_co_id=owner_co_id,
        )
        return j.get("data") or []

    def search_tracking(self, tracking_no: str, owner_co_id: int | str) -> dict:
        """按快递单号查询匹配订单 / 售后单。"""
        tracking_no = _s(tracking_no)
        if not tracking_no:
            raise ApiError("请输入或扫描快递单号")
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/search/v2",
            {"data": {"value": tracking_no, "type": "l_id", "isPromptMessage": True}, "uid": "", "coid": ""},
            owner_co_id=owner_co_id,
        )
        data = j.get("data") or {}
        entries = data.get("list") or []
        return {
            "matched": len(entries) > 0,
            "list": entries,
            "tipMsg": _s(data.get("tipMsg")),
            "hasRiskWarn": bool(data.get("hasRiskWarn")),
            "riskWarnMsg": _s(data.get("riskWarnMsg")),
        }

    def _page_list_v2(self, owner_co_id: int | str, filter_dict: dict | None = None, page: int = 1, page_size: int = 60) -> tuple[list[dict], dict]:
        req_data = {
            "sku_type": 1,
            "enabled": "1",
            "queryFlds": SKU_QUERY_FLDS,
            "orderBy": "",
        }
        if filter_dict:
            req_data.update(filter_dict)
        payload = {
            "page": {
                "currentPage": max(1, int(page)),
                "pageSize": min(200, max(10, int(page_size))),
                "hasPageInfo": False,
                "pageAction": 1,
            },
            "data": req_data,
            "ip": "",
            "coid": str(self.coid),
            "uid": str(self.uid),
        }
        j = self._post_api(
            API_WEB,
            "ItemApi/ItemSku/GetPageListV2",
            payload,
            owner_co_id=owner_co_id,
            extra_query={"__from": "web_component"},
        )
        rows = j.get("data")
        return (rows if isinstance(rows, list) else []), (j.get("page") or {})

    def item_detail_v2(self, owner_co_id: int | str, code: str) -> dict | None:
        """按商品编码精确查完整档案（参考 jst-batch-inbound/jst.py item_detail）。"""
        try:
            j = self._post_api(
                API_ERP,
                "ItemApi/ItemSku/GetEditOrCreateItemSkuInfoV2",
                {"data": _s(code), "uid": str(self.uid), "coid": str(self.coid)},
                owner_co_id=owner_co_id,
            )
        except Exception:
            return None
        b = (j.get("data") or {}).get("basicItemSkuInfo") or {}
        if not _s(b.get("sku_id")):
            return None
        return {
            "sku_id": _s(b.get("sku_id")),
            "i_id": _s(b.get("i_id")),
            "name": _s(b.get("name")),
            "sku_code": _s(b.get("sku_code")),
            "_sku_codes": _s(b.get("_sku_codes") or b.get("sku_code")),
            "properties_value": _s(b.get("properties_value")),
            "pic": b.get("pic"),
            "enabled": b.get("enabled"),
        }

    def lookup_by_barcode(self, owner_co_id: int | str, code: str) -> list[dict]:
        """按 69 码 / 主条码 / 辅助条码 / SKU 编码精确反查全部命中商品（支持全库检索与一码多品）。"""
        code = _s(code)
        if not code:
            return []
        cl = code.lower()
        hits: dict[str, dict] = {}

        # 1) 按 sku_code（69 码 / 主条码 / 辅助条码）服务端精确筛选
        try:
            rows, _ = self._page_list_v2(owner_co_id, {"sku_code": code}, page=1, page_size=200)
            for r in rows:
                sid = _s(r.get("sku_id"))
                if not sid:
                    continue
                barcodes = [c.lower() for c in extract_all_barcodes(r)]
                if cl in barcodes or sid.lower() == cl:
                    hits[sid] = r
        except Exception:
            pass

        # 2) 按 sku_id 服务端精确筛选
        try:
            rows, _ = self._page_list_v2(owner_co_id, {"sku_id": code}, page=1, page_size=100)
            for r in rows:
                sid = _s(r.get("sku_id"))
                if sid and sid.lower() == cl:
                    hits[sid] = r
        except Exception:
            pass

        # 3) 精确档案接口兜底
        if not hits:
            detail = self.item_detail_v2(owner_co_id, code)
            if detail and _s(detail.get("sku_id")):
                hits[detail["sku_id"]] = detail

        return list(hits.values())

    def search_skus_catalog(self, owner_co_id: int | str, keyword: str = "", page: int = 1, page_size: int = 50) -> dict:
        """分页检索货主商品资料（支持按 69 码/条码、SKU 编码、商品名称精准服务端检索）。"""
        kw = _s(keyword)
        if not kw:
            rows, pg = self._page_list_v2(owner_co_id, None, page=page, page_size=page_size)
            return {"rows": rows, "page": pg}

        kl = kw.lower()
        merged: dict[str, dict] = {}
        # 依次按 sku_code（69 码）、sku_id、name 走服务端过滤并合并去重
        for field in ("sku_code", "sku_id", "name"):
            try:
                rows, _ = self._page_list_v2(owner_co_id, {field: kw}, page=1, page_size=page_size)
                for r in rows:
                    sid = _s(r.get("sku_id"))
                    if not sid:
                        continue
                    haystack = " ".join([
                        sid,
                        _s(r.get("i_id")),
                        _s(r.get("name")),
                        _s(r.get("properties_value")),
                        " ".join(extract_all_barcodes(r)),
                    ]).lower()
                    if kl in haystack:
                        merged[sid] = r
            except Exception:
                continue

        return {"rows": list(merged.values()), "page": {"currentPage": 1, "pageSize": page_size}}

    def query_skus_detail(self, owner_co_id: int | str, sku_ids: list[str], return_type: str = "退货") -> list[dict]:
        """调用 afterSaleApi/scanning/query/skus 补全无信息件 SKU 的标准收货条目。"""
        skus_param = [{"skuid": _s(s), "qty": 1} for s in sku_ids if _s(s)]
        if not skus_param:
            return []
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/query/skus",
            {"data": {"skus": skus_param, "coId": _int(owner_co_id), "type": return_type}, "uid": "", "coid": ""},
            owner_co_id=owner_co_id,
        )
        groups = j.get("data") or []
        items = []
        for g in groups:
            for it in (g.get("items") or []):
                items.append(it)
        return items

    def check_exist_skus(self, owner_co_id: int | str, sku_ids: list[str]) -> list:
        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/exist/skus",
            {"data": [s for s in sku_ids if s], "uid": "", "coid": ""},
            owner_co_id=owner_co_id,
        )
        return j.get("data") or []

    def save_goods(
        self,
        owner_co_id: int | str,
        tracking_no: str,
        items: list[dict],
        is_info_order: bool = False,
        order_meta: dict | None = None,
        question_type: str | None = None,
        remark: str | None = None,
        allow_repeat: bool = False,
    ) -> dict:
        """提交售后扫描入库（支持有信息件 / 无信息件、多 SKU、正品 + 次品拆分）。"""
        owner_id = _int(owner_co_id)
        if owner_id == 2147483647 or owner_id <= 0:
            raise ApiError("提交入库前必须指定具体的收货商家（不能选择「所有商家」）")
        tracking_no = _s(tracking_no)
        if not tracking_no:
            raise ApiError("快递单号不能为空")
        if not items:
            raise ApiError("请至少添加一件收货商品")

        # 1. 提交前先走一遍 exist/skus 校验（与官方前端流程保持一致）
        sku_list = []
        for it in items:
            sid = _s(it.get("skuId"))
            if sid and sid not in sku_list:
                sku_list.append(sid)
        try:
            self.check_exist_skus(owner_id, sku_list)
        except Exception:
            pass

        meta = order_meta or {}
        o_id = _int(meta.get("oId"), 0) if is_info_order else 0
        as_id = _int(meta.get("asId"), 0) if is_info_order else 0
        so_id = meta.get("soId") if is_info_order else None
        order_type = meta.get("type") if is_info_order else None
        lc_name = meta.get("lcName") if is_info_order else None
        order_labels = list(meta.get("orderLabels") or []) if is_info_order else []

        save_items = []
        for it in items:
            good_qty = max(0, _int(it.get("goodQty"), 0))
            defective_qty = max(0, _int(it.get("defectiveQty"), 0))
            current_qty = good_qty + defective_qty
            if current_qty <= 0:
                continue
            save_items.append(
                {
                    "kId": _s(it.get("kId")) or str(uuid.uuid4()),
                    "asIId": _int(it.get("asIId") or it.get("asiId"), 0),
                    "oiId": _int(it.get("oiId"), 0) if is_info_order else 0,
                    "skuId": _s(it.get("skuId")),
                    "type": _s(it.get("type")) or "退货",
                    "iId": _s(it.get("iId")) or _s(it.get("skuId")),
                    "qty": _int(it.get("qty"), 0) if is_info_order else 0,
                    "currentQty": current_qty,
                    "isGift": bool(it.get("isGift", False)),
                    "amount": _float(it.get("amount"), 0),
                    "defectiveQty": defective_qty,
                    "custom1Qty": 0,
                    "custom2Qty": 0,
                    "custom3Qty": 0,
                    "supplierId": _int(it.get("supplierId"), 0),
                    "producedDate": it.get("producedDate"),
                    "expirationDate": it.get("expirationDate"),
                    "skuSns": it.get("skuSns") or [],
                    "packSns": it.get("packSns") or [],
                    "des": it.get("des"),
                    "batchId": it.get("batchId"),
                    "printId": _int(it.get("printId"), 1),
                    "supplierName": it.get("supplierName"),
                    "name": _s(it.get("name")),
                    "combineSkuId": it.get("combineSkuId"),
                    "pic": it.get("pic"),
                    "propertiesValue": it.get("propertiesValue"),
                    "skuType": it.get("skuType"),
                    "LId": tracking_no if is_info_order else None,
                    "buId": it.get("buId"),
                    "price": it.get("price"),
                    "create": False,
                    "perUnit": it.get("perUnit"),
                    "skuSnsDict": None,
                }
            )

        if not save_items:
            raise ApiError("所有商品的正品与次品入库总数均不能为 0")

        payload = {
            "data": {
                "message": {
                    "lId": tracking_no,
                    "shopId": meta.get("shopId"),
                    "lcName": lc_name,
                    "questionType": question_type or None,
                    "remark": remark if remark is not None else ("" if is_info_order else None),
                    "shopBuyerId": None,
                    "receiverName": None,
                    "receiverMobile": None,
                    "searchValue": {"type": "l_id", "value": tracking_no},
                    "goodsSku": "",
                    "isInfoOrder": bool(is_info_order),
                    "goodsBox": "",
                    "coId": owner_id if is_info_order else 0,
                    "type": order_type,
                    "IsModifyQuestionType": bool(question_type),
                    "isModifyLId": False,
                    "AllowRepeat": bool(allow_repeat),
                    "CheckOrderItem": False,
                },
                "items": [
                    {
                        "ownerCoId": owner_id,
                        "coId": owner_id,
                        "oId": o_id,
                        "asId": as_id,
                        "type": order_type,
                        "scanField": "l_id",
                        "scanFieldText": "快递单号",
                        "scanValue": tracking_no,
                        "soId": so_id,
                        "orderLabels": order_labels,
                        "items": save_items,
                    }
                ],
            },
            "uid": "",
            "coid": "",
        }

        j = self._post_api(
            API_ERP,
            "afterSaleApi/scanning/save/goods",
            payload,
            owner_co_id=owner_id,
        )
        res = j.get("data")
        if not isinstance(res, dict) or res.get("success") not in (True, False):
            raise ApiResultUnknown("聚水潭未返回入库结果")
        if not res["success"]:
            raise ApiError(_s(res.get("message")) or "聚水潭入库保存未成功")
        return res
