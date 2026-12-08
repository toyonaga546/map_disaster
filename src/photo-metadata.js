// Read the wall clock and offset separately: interpreting a camera's local clock
// in the server's timezone would change the travel allowance by hours.
export function captureMetadata(exif) {
  const value=exif?.DateTimeOriginal;
  const match=typeof value==='string' && value.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if(!match)return {taken_at:null,taken_at_timezone:value?'invalid':'missing'};
  const local=match[1]+'-'+match[2]+'-'+match[3]+'T'+match[4]+':'+match[5]+':'+match[6];
  const wall=Date.parse(local+'Z');
  if(!Number.isFinite(wall) || new Date(wall).toISOString().slice(0,19)!==local)
    return {taken_at:null,taken_at_timezone:'invalid'};
  const offset=exif.OffsetTimeOriginal;
  const parts=typeof offset==='string' && offset.match(/^([+-])(\d{2}):(\d{2})$/);
  if(!parts || Number(parts[2])>14 || Number(parts[3])>59 || (Number(parts[2])===14 && Number(parts[3])!==0))
    return {taken_at:null,taken_at_local:local.replace('T',' '),taken_at_timezone:'unknown'};
  const minutes=(Number(parts[2])*60+Number(parts[3]))*(parts[1]==='+'?1:-1);
  return {taken_at:new Date(wall-minutes*60000).toISOString(),taken_at_timezone:'offset'};
}
