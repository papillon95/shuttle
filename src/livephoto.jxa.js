// 实况照片（Live Photo）：把一张 JPEG 和一段视频配成一对，iPhone / Mac「照片」能认出来。
// 只在 macOS 上用：osascript -l JavaScript livephoto.jxa.js <输入视频> <输入照片> <输出 .JPG> <输出 .MOV> <配对编号> <封面在第几秒>
// 苹果的要求：
//   照片：EXIF 的 MakerApple 字典里 17 号字段 = 配对编号
//   视频：QuickTime 元数据 com.apple.quicktime.content.identifier = 同一个编号，
//         另外要有一条 com.apple.quicktime.still-image-time 的定时元数据轨道，标出照片对应视频的哪一刻
// 用系统自带的 ImageIO / AVFoundation（通过 JavaScript for Automation 调），不用另外装东西。
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('AVFoundation');
ObjC.import('CoreMedia');
ObjC.import('stdlib');

function fail(msg) {
  $.NSFileHandle.fileHandleWithStandardError.writeData($(String(msg) + '\n').dataUsingEncoding($.NSUTF8StringEncoding));
  $.exit(1);
}
function wait(sec) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(sec));
}

// AVFoundation 的类在 JXA 里不能直接用 $.类名 取到，要按名字找
const K = (n) => $.NSClassFromString(n);

function run(argv) {
  if (argv.length < 6) fail('usage: in.mp4 still.jpg out.JPG out.MOV uuid stillSec');
  const [inVideo, inStill, outJpg, outMov, uuid] = argv;
  const stillSec = Number(argv[5]) || 0;
  const url = (p) => $.NSURL.fileURLWithPath(p);
  const fm = $.NSFileManager.defaultManager;
  fm.removeItemAtURLError(url(outJpg), null);
  fm.removeItemAtURLError(url(outMov), null);

  // ---------- 照片：写入配对编号 ----------
  const src = $.CGImageSourceCreateWithURL(url(inStill), $());
  if (!src) fail('cannot read still image');
  const props = $.NSMutableDictionary.alloc.init;
  const old = ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(src, 0, $()));
  if (old && !old.isNil()) props.addEntriesFromDictionary(old);
  const maker = $.NSMutableDictionary.alloc.init;
  maker.setObjectForKey($(uuid), $('17'));
  props.setObjectForKey(maker, $('{MakerApple}'));
  props.setObjectForKey($(0.92), $('kCGImageDestinationLossyCompressionQuality'));
  const dest = $.CGImageDestinationCreateWithURL(url(outJpg), $('public.jpeg'), 1, $());
  if (!dest) fail('cannot create jpeg');
  $.CGImageDestinationAddImageFromSource(dest, src, 0, props);
  if (!$.CGImageDestinationFinalize(dest)) fail('cannot write jpeg');

  // ---------- 视频：原样拷贝画面（不重新编码），加配对编号和封面时刻 ----------
  const asset = K('AVURLAsset').URLAssetWithURLOptions(url(inVideo), $());
  const vtracks = asset.tracksWithMediaType($.AVMediaTypeVideo);
  if (vtracks.count < 1) fail('no video track');
  const vtrack = vtracks.objectAtIndex(0);
  const reader = K('AVAssetReader').assetReaderWithAssetError(asset, null);
  const out = K('AVAssetReaderTrackOutput').assetReaderTrackOutputWithTrackOutputSettings(vtrack, $());
  reader.addOutput(out);

  const writer = K('AVAssetWriter').assetWriterWithURLFileTypeError(url(outMov), $.AVFileTypeQuickTimeMovie, null);
  if (!writer || writer.isNil()) fail('cannot create mov');
  const idItem = K('AVMutableMetadataItem').metadataItem;
  idItem.keySpace = $.AVMetadataKeySpaceQuickTimeMetadata;
  idItem.key = $('com.apple.quicktime.content.identifier');
  idItem.value = $(uuid);
  idItem.dataType = $('com.apple.metadata.datatype.UTF-8');
  writer.metadata = $.NSArray.arrayWithObject(idItem);

  const input = K('AVAssetWriterInput').assetWriterInputWithMediaTypeOutputSettingsSourceFormatHint($.AVMediaTypeVideo, $(), vtrack.formatDescriptions.objectAtIndex(0));
  input.expectsMediaDataInRealTime = false;
  input.transform = vtrack.preferredTransform;
  writer.addInput(input);

  // 封面时刻：一条 int8 的定时元数据轨道（格式描述直接从这组元数据取）
  const stillItem = K('AVMutableMetadataItem').metadataItem;
  stillItem.keySpace = $.AVMetadataKeySpaceQuickTimeMetadata;
  stillItem.key = $('com.apple.quicktime.still-image-time');
  stillItem.value = $.NSNumber.numberWithInt(-1);
  stillItem.dataType = $('com.apple.metadata.datatype.int8');
  const range = $.CMTimeRangeMake($.CMTimeMakeWithSeconds(stillSec, 600), $.CMTimeMake(1, 600));
  const group = K('AVTimedMetadataGroup').alloc.initWithItemsTimeRange($.NSArray.arrayWithObject(stillItem), range);
  const desc = group.copyFormatDescription;
  if (!desc) fail('cannot create metadata format');
  const metaInput = K('AVAssetWriterInput').assetWriterInputWithMediaTypeOutputSettingsSourceFormatHint($.AVMediaTypeMetadata, $(), desc);
  metaInput.expectsMediaDataInRealTime = false;
  const adaptor = K('AVAssetWriterInputMetadataAdaptor').assetWriterInputMetadataAdaptorWithAssetWriterInput(metaInput);
  writer.addInput(metaInput);

  if (!writer.startWriting) fail('startWriting failed: ' + (writer.error.isNil() ? '' : writer.error.localizedDescription.js));
  writer.startSessionAtSourceTime($.kCMTimeZero);
  if (!reader.startReading) fail('startReading failed');

  if (!adaptor.appendTimedMetadataGroup(group)) fail('cannot append still-image-time');
  metaInput.markAsFinished;

  let n = 0;
  for (let guard = 0; guard < 200000; guard++) {
    if (!input.readyForMoreMediaData) {
      wait(0.005);
      continue;
    }
    const buf = out.copyNextSampleBuffer;
    // 读完时返回空（JXA 里不一定是 null），以读取状态为准：1 = 还在读
    if (!buf || Number(reader.status) !== 1) break;
    if (!input.appendSampleBuffer(buf)) fail('append failed: ' + (writer.error.isNil() ? '' : writer.error.localizedDescription.js));
    n++;
  }
  input.markAsFinished;
  let done = false;
  writer.finishWritingWithCompletionHandler(() => (done = true));
  for (let i = 0; i < 6000 && !done && Number(writer.status) === 1; i++) wait(0.01);
  if (Number(writer.status) !== 2) fail('write failed: ' + (writer.error.isNil() ? writer.status : writer.error.localizedDescription.js));
  return JSON.stringify({ ok: true, frames: n });
}
