/** Customer business projection; protocol state and credentials stay in public PAP. */
export interface BusinessSite {
  id:string;label:string;domain:string;issuer:string;resource:string;
  description?:{methods:string[];profile?:string};service?:{store_id?:string};
}
export interface PapRequestOptions {
  maxResponseBytes?: number;
  /** Synchronous local check at the final PAP SDK handoff. Never sent to the merchant. */
  beforeDispatch?: () => void;
  /** A proven non-send. A local failure before SDK handoff has no SDK verdict. */
  onNotSent?: (verdict?: {code: string; approvalPending: boolean}) => void;
  /** A successful metadata read whose final PAP check failed can only disprove a binding. */
  onInterruptedMetadata?: (data: unknown) => void;
}
export interface PapPort {
  readonly apiVersion:number;
  sites():BusinessSite[];
  status(ref?:string):any[];
  connect(domain:string):Promise<{connectionRef:string}>;
  identity(ref:string):{issuer:string;resource:string;signedIn:boolean;clientId?:string;userId?:string};
  request(ref:string,method:string,params:unknown,signal?:AbortSignal,options?:PapRequestOptions):Promise<any>;
  canAccess?(ref:string):boolean;
  /** Chat ownership is independent of whether a particular remote session is connected. */
  isCurrentIdentity?(ref:string):boolean;
  capabilityCacheKey?(ref:string):string;
  prepareDomain?(domain:string,reuse?:boolean):Promise<void>;
  askBinding?(ref:string,signal?:AbortSignal):Promise<{operationRef:string;sessionKey:string}>;
  askDiscoveryGeneration?(ref:string):number|undefined;
  catalogWithoutBinding?(ref:string,storeId:string):boolean;
  refresh?(reloadOperations?: boolean,signal?:AbortSignal):Promise<void>;
  hostedPayment?(ref:string,link:string,checkoutId:string):Promise<any>;
}
