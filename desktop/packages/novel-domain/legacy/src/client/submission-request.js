/** Keep reviewed file digests inside the signed request, separate from its one-use token. */
export function preserveSubmissionAuthorizations(payload={}) {
  if(!payload.submission||typeof payload.submission!=='object')return payload
  const candidates=[payload.submissionAuthorization,payload.authorization,payload.submission.authorizations]
  const authorization=candidates.find(value=>value&&typeof value==='object'&&Object.hasOwn(value,'proseDigest')&&Object.hasOwn(value,'deltaDigest')&&Array.isArray(value.fileSet))
  if(!authorization)return payload
  return {...payload,root:typeof payload.root==='string'&&payload.root?payload.root:payload.submission.root,
    submission:{...payload.submission,authorizations:{proseDigest:authorization.proseDigest,deltaDigest:authorization.deltaDigest,fileSet:[...authorization.fileSet]}}}
}
