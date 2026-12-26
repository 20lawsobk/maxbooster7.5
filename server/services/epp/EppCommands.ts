import { randomBytes } from "node:crypto";

export interface EppContact {
  name: string;
  org?: string;
  address: {
    street: string;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  };
  phone?: string;
  email: string;
}
export interface EppDomain {
  fqdn: string;
  years: number;
  nameservers: string[];
  registrantId: string;
  adminId: string;
  techId: string;
  authInfo?: string;
}

class RawXml {
  constructor(readonly value: string) {}
}
/** Marks XML built by this file. Never pass customer input to it. */
const raw = (value: string) => new RawXml(value);
const ENTITIES: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
};

/** Escapes every inserted value, so a name or address cannot add commands. */
function xml(parts: TemplateStringsArray, ...values: unknown[]): string {
  return parts.reduce((text, part, index) => {
    const value = values[index - 1];
    if (value === undefined || value === null)
      throw new Error("A required registry field is missing");
    return (
      text +
      (value instanceof RawXml
        ? value.value
        : String(value).replace(/[&<>"']/g, (c) => ENTITIES[c])) +
      part
    );
  });
}
const hosts = (names: string[]) =>
  names.map((name) => xml`<domain:hostObj>${name}</domain:hostObj>`).join("");
/** Whoever holds this code can move the domain, so it must be unguessable. */
const authCode = () => `${randomBytes(12).toString("base64url")}aA1!`;

export class EppCommands {
  static hello() {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <hello/>
</epp>`;
  }

  static login(user: string, pass: string, trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <login>
      <clID>${user}</clID>
      <pw>${pass}</pw>
      <options>
        <version>1.0</version>
        <lang>en</lang>
      </options>
      <svcs>
        <objURI>urn:ietf:params:xml:ns:domain-1.0</objURI>
        <objURI>urn:ietf:params:xml:ns:contact-1.0</objURI>
        <objURI>urn:ietf:params:xml:ns:host-1.0</objURI>
      </svcs>
    </login>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static logout(trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <logout/>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainCheck(fqdns: string[], trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <check>
      <domain:check xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        ${raw(fqdns.map((f) => xml`<domain:name>${f}</domain:name>`).join(""))}
      </domain:check>
    </check>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainInfo(fqdn: string, trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <info>
      <domain:info xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name hosts="all">${fqdn}</domain:name>
      </domain:info>
    </info>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static contactCreate(
    id: string,
    contact: EppContact,
    trid: string,
  ) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <create>
      <contact:create xmlns:contact="urn:ietf:params:xml:ns:contact-1.0">
        <contact:id>${id}</contact:id>
        <contact:postalInfo type="int">
          <contact:name>${contact.name}</contact:name>
          ${contact.org ? raw(xml`<contact:org>${contact.org}</contact:org>`) : ""}
          <contact:addr>
            <contact:street>${contact.address.street}</contact:street>
            <contact:city>${contact.address.city}</contact:city>
            <contact:sp>${contact.address.state}</contact:sp>
            <contact:pc>${contact.address.postalCode}</contact:pc>
            <contact:cc>${contact.address.country}</contact:cc>
          </contact:addr>
        </contact:postalInfo>
        ${contact.phone ? raw(xml`<contact:voice>${contact.phone}</contact:voice>`) : ""}
        <contact:email>${contact.email}</contact:email>
        <contact:authInfo>
          <contact:pw>${authCode()}</contact:pw>
        </contact:authInfo>
      </contact:create>
    </create>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainCreate(params: EppDomain, trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <create>
      <domain:create xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name>${params.fqdn}</domain:name>
        <domain:period unit="y">${params.years}</domain:period>
        <domain:ns>
          ${raw(hosts(params.nameservers))}
        </domain:ns>
        <domain:registrant>${params.registrantId}</domain:registrant>
        <domain:contact type="admin">${params.adminId}</domain:contact>
        <domain:contact type="tech">${params.techId}</domain:contact>
        <domain:authInfo>
          <domain:pw>${params.authInfo || authCode()}</domain:pw>
        </domain:authInfo>
      </domain:create>
    </create>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainUpdate(
    fqdn: string,
    addNs: string[],
    remNs: string[],
    trid: string,
  ) {
    let addSection = "";
    if (addNs?.length > 0) {
      addSection = `<domain:add><domain:ns>${hosts(addNs)}</domain:ns></domain:add>`;
    }
    let remSection = "";
    if (remNs?.length > 0) {
      remSection = `<domain:rem><domain:ns>${hosts(remNs)}</domain:ns></domain:rem>`;
    }

    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <update>
      <domain:update xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name>${fqdn}</domain:name>
        ${raw(addSection)}
        ${raw(remSection)}
      </domain:update>
    </update>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainRenew(
    fqdn: string,
    curExpDate: string,
    years: number,
    trid: string,
  ) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <renew>
      <domain:renew xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name>${fqdn}</domain:name>
        <domain:curExpDate>${curExpDate}</domain:curExpDate>
        <domain:period unit="y">${years}</domain:period>
      </domain:renew>
    </renew>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static contactCheck(ids: string[], trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <check>
      <contact:check xmlns:contact="urn:ietf:params:xml:ns:contact-1.0">
        ${raw(ids.map((id) => xml`<contact:id>${id}</contact:id>`).join("\n        "))}
      </contact:check>
    </check>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainDelete(fqdn: string, trid: string) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <delete>
      <domain:delete xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name>${fqdn}</domain:name>
      </domain:delete>
    </delete>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }

  static domainTransfer(
    fqdn: string,
    authCode: string,
    op: "request" | "query" | "approve" | "reject" | "cancel",
    trid: string,
  ) {
    return xml`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<epp xmlns="urn:ietf:params:xml:ns:epp-1.0">
  <command>
    <transfer op="${op}">
      <domain:transfer xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">
        <domain:name>${fqdn}</domain:name>
        <domain:authInfo>
          <domain:pw>${authCode}</domain:pw>
        </domain:authInfo>
      </domain:transfer>
    </transfer>
    <clTRID>${trid}</clTRID>
  </command>
</epp>`;
  }
}
