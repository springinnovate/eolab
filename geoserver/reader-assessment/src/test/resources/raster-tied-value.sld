<?xml version='1.0' encoding='utf-8'?>
<sld:StyledLayerDescriptor xmlns:ogc="http://www.opengis.net/ogc" xmlns:sld="http://www.opengis.net/sld" version="1.0.0">
  <sld:NamedLayer>
    <sld:Name>eolab:depth</sld:Name>
    <sld:UserStyle>
      <sld:FeatureTypeStyle>
        <sld:Transformation>
          <ogc:Function name="eolabMaskRasterValue">
            <ogc:Literal>ranges</ogc:Literal>
            <ogc:Literal>0.0,0.0|,0.0|0.0,</ogc:Literal>
          </ogc:Function>
        </sld:Transformation>
        <sld:Rule>
          <sld:RasterSymbolizer>
            <sld:Opacity>1</sld:Opacity>
            <sld:ColorMap type="values">
              <sld:ColorMapEntry quantity="1" color="#ff0000" opacity="0.5" label="0" />
              <sld:ColorMapEntry quantity="2" color="#000000" opacity="0.2" label="Below 0" />
              <sld:ColorMapEntry quantity="3" color="#ffffff" opacity="1.0" label="Above 0" />
            </sld:ColorMap>
          </sld:RasterSymbolizer>
        </sld:Rule>
      </sld:FeatureTypeStyle>
    </sld:UserStyle>
  </sld:NamedLayer>
</sld:StyledLayerDescriptor>
