import { describe, expect, it } from 'vitest';
import { sentenceBounds } from '../src/reader-sentence';

describe('reader sentence selection',()=>{
  it.each([
    ['出发。到了吗？到了！','到','到了吗？'],
    ['出发。到了吗？到了！','！','到了！'],
    ['风停了。海面平静。','停','风停了。'],
    ['前句。“好啊！”（下一句。）','”','“好啊！”'],
    ['说：「慢点……」再走。','慢','说：「慢点……」'],
    ['开始；（真的？！）继续。','真','（真的？！）'],
    ['One.  "Two!" Three?','w','"Two!"'],
    ['Earlier; One sentence. Next.','sentence','One sentence.'],
    ['  没有标点的整段文字  ','整','没有标点的整段文字'],
    ['第一行\r\n第二行\n最后','二','第二行'],
    ['海🌊。潮汐','潮','潮汐']
  ])('selects in %s at %s',(text,needle,expected)=>{
    const bounds = sentenceBounds(text,text.indexOf(needle));
    expect(bounds && text.slice(...bounds)).toBe(expected);
  });
  it('does not select a blank line',()=>expect(sentenceBounds('   \n',1)).toBeUndefined());
  it.each([
    ['前句。“海上的风\n吹过了\n远处的岛。”下一句。','吹','“海上的风\n吹过了\n远处的岛。”'],
    ['Heading\n\nThe tide\r\nreturns to\r\nthe bay! Next.','returns','The tide\r\nreturns to\r\nthe bay!'],
    ['标题\n\n第一行\n第二行\n第三行\n\n新段落','二','第一行\n第二行\n第三行']
  ])('expands a middle-line PDF hit in %s',(text,needle,expected)=>{
    const bounds=sentenceBounds(text,text.indexOf(needle),true);
    expect(bounds && text.slice(...bounds)).toBe(expected);
  });
});
